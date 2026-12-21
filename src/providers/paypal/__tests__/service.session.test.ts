import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  capturedOrderRoute,
  capturedPayments,
  createService,
  mockPayPal,
  order,
  sessionData,
  stringContaining,
  stringMatching,
} from '../_testing';
import { PayPalProviderService } from '../lib/service';
import { recordedBody, recordedEvent, recordedOrder, recordedReply } from './recorded';
import { bodyOf, sentField } from './sent';
import { authorizationOf, captureOf, errorBody, VERIFIED } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const createOrder = { 'POST /v2/checkout/orders': recordedReply('order-created', 'create order') };
const updated = recordedReply('order-created', 'update amount #2');

describe('initiatePayment', () => {
  it('creates an authorize order carrying the session id and echoes it', async () => {
    const calls = mockPayPal(createOrder);
    const { service } = createService({ auto_capture: false });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result).toEqual({
      id: 'ORDER1',
      data: {
        session_id: 'payses_1',
        paypal_order_id: 'ORDER1',
        intent: 'AUTHORIZE',
        currency_code: 'EUR',
        amount: '10.50',
        status: 'PAYER_ACTION_REQUIRED',
        authorization_id: null,
        capture_id: null,
      },
    });
    const unit = { custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' } };
    expect(calls[0]?.body).toBe(
      JSON.stringify({
        intent: 'AUTHORIZE',
        payment_source: { paypal: { experience_context: { shipping_preference: 'NO_SHIPPING' } } },
        purchase_units: [unit],
      }),
    );
    expect(calls[0]?.headers['paypal-request-id']).toBe('payses_1-create');
  });

  it('sends brand_name and soft_descriptor when they are configured', async () => {
    const calls = mockPayPal({ 'POST /v2/checkout/orders': recordedReply('order-created-branded', 'create order') });
    const { service } = createService({ brand_name: 'Muster Shop', soft_descriptor: 'MUSTER SHOP' });

    await service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id: 'payses_1' } });

    expect(calls[0]?.body).toBe(
      JSON.stringify({
        intent: 'CAPTURE',
        payment_source: {
          paypal: { experience_context: { shipping_preference: 'NO_SHIPPING', brand_name: 'Muster Shop' } },
        },
        purchase_units: [
          { custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' }, soft_descriptor: 'MUSTER SHOP' },
        ],
      }),
    );
  });

  it('sends the return and cancel URLs with a pay-now page and hands the approval link of PayPal to the storefront', async () => {
    const calls = mockPayPal({ 'POST /v2/checkout/orders': recordedReply('order-created-redirect', 'create order') });
    const { service } = createService({
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result.data).toStrictEqual({
      ...sessionData({ intent: 'CAPTURE', status: 'PAYER_ACTION_REQUIRED' }),
      approve_url: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER1',
    });
    const unit = { custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' } };
    expect(calls[0]?.body).toBe(
      JSON.stringify({
        intent: 'CAPTURE',
        payment_source: {
          paypal: {
            experience_context: {
              shipping_preference: 'NO_SHIPPING',
              return_url: 'https://shop.example/paypal/return',
              cancel_url: 'https://shop.example/checkout',
              user_action: 'PAY_NOW',
            },
          },
        },
        purchase_units: [unit],
      }),
    );
  });

  it('hands out no approval link when PayPal answers without a payer-action link', async () => {
    mockPayPal({
      'POST /v2/checkout/orders': recordedReply('order-created', 'create order without payment source'),
    });
    const { service } = createService({
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result.data).not.toHaveProperty('approve_url');
  });

  // The sandbox and the spec's examples only show https://www.(sandbox.)paypal.com/checkoutnow; the storefront
  // sends the browser to whatever this link says
  it.each([
    'http://www.sandbox.paypal.com/checkoutnow?token=ORDER1',
    'javascript:alert(1)',
    'checkoutnow?token=ORDER1',
  ])('hands out no approval link when the payer-action link is %j', async (href) => {
    const reply = recordedReply('order-created-redirect', 'create order');
    const body = recordedBody<{ links: { rel: string; href: string }[] }>('order-created-redirect', 'create order');
    for (const link of body.links) if (link.rel === 'payer-action') link.href = href;
    mockPayPal({ 'POST /v2/checkout/orders': { ...reply, body } });
    const { service } = createService({
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result.data).toStrictEqual(sessionData({ intent: 'CAPTURE', status: 'PAYER_ACTION_REQUIRED' }));
  });

  it('hands out no approval link when the order reply carries no links', async () => {
    const reply = recordedReply('order-created-redirect', 'create order');
    const body = recordedBody<{ links?: unknown }>('order-created-redirect', 'create order');
    delete body.links;
    mockPayPal({ 'POST /v2/checkout/orders': { ...reply, body } });
    const { service } = createService({
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result.data).toStrictEqual(sessionData({ intent: 'CAPTURE', status: 'PAYER_ACTION_REQUIRED' }));
  });

  it('hands out no approval link without the return URL, as PayPal would strand the buyer on its page', async () => {
    mockPayPal(createOrder);

    const result = await createService({ auto_capture: false }).service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect(result.data).not.toHaveProperty('approve_url');
  });

  it('hands disable_funding to the storefront in the session data and leaves the order request as it was', async () => {
    const calls = mockPayPal(createOrder);
    const { service } = createService({ auto_capture: false, disable_funding: ['card', 'paylater'] });

    const result = await service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    const unit = { custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' } };
    expect(result.data).toStrictEqual({
      ...sessionData({ status: 'PAYER_ACTION_REQUIRED' }),
      disable_funding: ['card', 'paylater'],
    });
    expect(calls[0]?.body).toBe(
      JSON.stringify({
        intent: 'AUTHORIZE',
        payment_source: { paypal: { experience_context: { shipping_preference: 'NO_SHIPPING' } } },
        purchase_units: [unit],
      }),
    );
  });

  it('overwrites forged settlement ids and drops foreign keys', async () => {
    mockPayPal(createOrder);
    const { service } = createService();

    const result = await service.initiatePayment({
      amount: 1,
      currency_code: 'EUR',
      data: { session_id: 's', capture_id: 'FORGED', authorization_id: 'FORGED', extra: 1 },
    });

    expect(result.data).toMatchObject({ capture_id: null, authorization_id: null });
    expect(result.data).not.toHaveProperty('extra');
  });

  it('uses intent CAPTURE by default', async () => {
    const calls = mockPayPal(createOrder);
    const { service } = createService();

    const result = await service.initiatePayment({ amount: 1, currency_code: 'EUR', data: { session_id: 's' } });

    expect(result.data?.intent).toBe('CAPTURE');
    expect(sentField(calls[0], 'intent')).toBe('CAPTURE');
  });

  it('formats zero-decimal currencies without decimals', async () => {
    mockPayPal(createOrder);
    const { service } = createService();

    const result = await service.initiatePayment({ amount: 1000, currency_code: 'JPY', data: { session_id: 's' } });

    expect(result.data?.amount).toBe('1000');
  });

  it('rounds half up exactly', async () => {
    mockPayPal(createOrder);
    const { service } = createService();

    const result = await service.initiatePayment({ amount: 1.005, currency_code: 'EUR', data: { session_id: 's' } });

    expect(result.data?.amount).toBe('1.01');
  });

  it.each([
    ['HUF', 1000.5, '1001'],
    ['TWD', 99.5, '100'],
    ['JPY', 1000.4, '1000'],
  ])('formats %s without decimals, rounding half up', async (currency_code, amount, expected) => {
    mockPayPal(createOrder);
    const { service } = createService();

    const result = await service.initiatePayment({ amount, currency_code, data: { session_id: 's' } });

    expect(result.data?.amount).toBe(expected);
  });

  it.each(['ISK', 'INR', 'XXX'])('rejects %s, which PayPal does not support, without a request', async (code) => {
    const calls = mockPayPal(createOrder);
    const { service } = createService();

    await expect(
      service.initiatePayment({ amount: 1, currency_code: code, data: { session_id: 's' } }),
    ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA, message: stringContaining('support') });
    expect(calls).toEqual([]);
  });

  it('formats a TWD update without decimals and refuses an unsupported refund currency', async () => {
    const calls = mockPayPal({
      'GET /v2/checkout/orders/ORDER1': { body: recordedOrder('PAYER_ACTION_REQUIRED') },
      'PATCH /v2/checkout/orders/ORDER1': updated,
    });
    const { service } = createService();
    const twd = sessionData({ currency_code: 'TWD', amount: '100', capture_id: 'CAP1' });

    const result = await service.updatePayment({ amount: 250, currency_code: 'TWD', data: twd });
    await expect(
      service.refundPayment({
        amount: 1,
        data: { ...twd, currency_code: 'INR' },
        context: { idempotency_key: 'r1' },
      }),
    ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA });

    expect(result.data).toMatchObject({ amount: '250' });
    expect(calls.map((call) => call.method)).toEqual(['GET', 'PATCH']);
  });

  it('throws without a session id', async () => {
    mockPayPal(createOrder);
    const { service } = createService();

    await expect(service.initiatePayment({ amount: 1, currency_code: 'EUR', data: {} })).rejects.toThrow('session_id');
  });
});

const UNIT = "/purchase_units/@reference_id=='default'";
const orderOf = (items?: unknown[]) => {
  const created = recordedOrder('PAYER_ACTION_REQUIRED');
  return { ...created, purchase_units: [{ ...created.purchase_units[0], ...(items && { items }) }] };
};
const tile = { name: 'Tile', quantity: '1', unit_amount: { currency_code: 'EUR', value: '10.50' } };
const checkoutAt = (unitPrice: string) => ({
  shipping_address: null,
  items: [{ title: 'Ofen', quantity: 2, unit_price: unitPrice }],
  totals: { item_subtotal: (Number(unitPrice) * 2).toFixed(2), shipping_subtotal: '0.00', discount_subtotal: '0.00' },
});
const amountOnly = { op: 'replace', path: `${UNIT}/amount`, value: { currency_code: 'EUR', value: '20.00' } };
const patchOf = async (items: unknown[] | undefined, paypalCheckout?: unknown) => {
  const calls = mockPayPal({
    'GET /v2/checkout/orders/ORDER1': { body: orderOf(items) },
    'PATCH /v2/checkout/orders/ORDER1': updated,
  });
  const data = sessionData(paypalCheckout === undefined ? {} : { paypal_checkout: paypalCheckout });
  const result = await createService().service.updatePayment({ amount: 20, currency_code: 'EUR', data });
  expect(result.data).toEqual(sessionData({ amount: '20.00' }));
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    'GET /v2/checkout/orders/ORDER1',
    'PATCH /v2/checkout/orders/ORDER1',
  ]);
  return bodyOf(calls[1]);
};

describe('updatePayment', () => {
  it('keeps the booked refund ids in the session data', async () => {
    mockPayPal({});
    const data = sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF1'] });

    const result = await createService().service.updatePayment({ amount: 10.5, currency_code: 'EUR', data });

    expect(result.data).toStrictEqual(data);
  });

  it('keeps disable_funding in the session data', async () => {
    mockPayPal({});
    const data = sessionData({ disable_funding: ['card'] });

    const result = await createService().service.updatePayment({ amount: 10.5, currency_code: 'EUR', data });

    expect(result.data).toStrictEqual(data);
  });

  it('keeps approve_url in the session data', async () => {
    mockPayPal({});
    const data = sessionData({ approve_url: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER1' });

    const result = await createService().service.updatePayment({ amount: 10.5, currency_code: 'EUR', data });

    expect(result.data).toStrictEqual(data);
  });

  it('patches only the amount of an order without items', async () => {
    expect(await patchOf(undefined)).toEqual([amountOnly]);
  });

  it('patches only the amount of an order without items even when the lines add up', async () => {
    expect(await patchOf(undefined, checkoutAt('10.00'))).toEqual([amountOnly]);
  });

  it('replaces items and breakdown of an order with items when the lines add up to the new amount', async () => {
    expect(await patchOf([tile], checkoutAt('10.00'))).toEqual([
      {
        op: 'replace',
        path: `${UNIT}/items`,
        value: [{ name: 'Ofen', quantity: '2', unit_amount: { currency_code: 'EUR', value: '10.00' } }],
      },
      {
        op: 'replace',
        path: `${UNIT}/amount`,
        value: {
          currency_code: 'EUR',
          value: '20.00',
          breakdown: {
            item_total: { currency_code: 'EUR', value: '20.00' },
            shipping: { currency_code: 'EUR', value: '0.00' },
            discount: { currency_code: 'EUR', value: '0.00' },
          },
        },
      },
    ]);
  });

  it.each([
    ['stale lines that add up to the old amount', checkoutAt('5.25')],
    ['no lines', undefined],
  ])('removes the items of an order with items given %s', async (_name, paypalCheckout) => {
    expect(await patchOf([tile], paypalCheckout)).toEqual([{ op: 'remove', path: `${UNIT}/items` }, amountOnly]);
  });

  it('patches only the amount when the PayPal order lists no purchase units', async () => {
    const calls = mockPayPal({
      // Deliberately partial: the recorded order without its purchase units
      'GET /v2/checkout/orders/ORDER1': {
        body: (({ purchase_units: _units, ...rest }) => rest)(recordedOrder('CREATED')),
      },
      'PATCH /v2/checkout/orders/ORDER1': { status: 204 },
    });

    await createService().service.updatePayment({ amount: 20, currency_code: 'EUR', data: sessionData() });

    expect(JSON.parse(calls[1]?.body ?? '')).toEqual([amountOnly]);
  });

  it('sends nothing when the amount is unchanged', async () => {
    const calls = mockPayPal({});
    const { service } = createService();

    const result = await service.updatePayment({ amount: 10.5, currency_code: 'EUR', data: sessionData() });

    expect(result.data).toEqual(sessionData());
    expect(calls).toEqual([]);
  });

  // A PayPal session without data has no PayPal order; funding-source.ts logs this refusal and records nothing
  it('refuses data without a PayPal order and asks PayPal nothing', async () => {
    const calls = mockPayPal({});
    const { service } = createService();

    await expect(
      service.updatePayment({ amount: 10.5, currency_code: 'EUR', data: { funding_source: 'paylater' } }),
    ).rejects.toMatchObject({ type: 'invalid_data', message: stringContaining('paypal_order_id') });
    expect(calls).toEqual([]);
  });

  it('refuses a currency change', async () => {
    mockPayPal({});
    const { service } = createService();

    await expect(service.updatePayment({ amount: 10, currency_code: 'USD', data: sessionData() })).rejects.toThrow(
      'currency',
    );
  });
});

const getOrder = (reply: { status?: number; body?: unknown }) => ({ 'GET /v2/checkout/orders/ORDER1': reply });
const alertOf = (logged: string[]): unknown => JSON.parse((logged[0] ?? '').replace('[paypal] ALERT delete ', ''));

describe('deletePayment', () => {
  // A session the provider marked before it asked PayPal for money
  const marked = sessionData({ payment_requested_at: '2026-12-17T20:00:00.000Z' });

  // The provider marks a session before its first money request and never clears the mark, so a session without it
  // has never asked PayPal for money
  it.each([
    ['CREATED', 'PayPal refuses the credentials', { status: 401, body: errorBody('AUTHENTICATION_FAILURE') }],
    ['APPROVED', 'PayPal is down', { status: 503, body: errorBody('SERVICE_UNAVAILABLE') }],
  ])('deletes an unmarked %s session without asking PayPal, also when %s', async (status, _name, reply) => {
    const calls = mockPayPal(getOrder(reply));
    const { service, logged } = createService();
    const data = sessionData({ status });

    expect(await service.deletePayment({ data })).toEqual({ data });
    expect({ calls, logged }).toEqual({ calls: [], logged: [] });
  });

  // v0.3.0 cleared the mark with null after a check, and a capture whose answer was lost could land after it
  it('asks PayPal for a session whose mark an earlier version cleared', async () => {
    const calls = mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service } = createService();

    await expect(
      service.deletePayment({ data: sessionData({ status: 'APPROVED', payment_requested_at: null }) }),
    ).rejects.toThrow('PayPal get order failed: 503');
    expect(calls.length).toBeGreaterThan(0);
  });

  // Not the code PAYMENT_SESSION_ALREADY_PAID: PayPal may hold nothing. Medusa's delete step skips the error and its
  // workflow then fails on the session left over (integration-tests/checkout.test.ts)
  it('fails the deletion of a marked session with the error of PayPal when it cannot read the order', async () => {
    mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: marked })).rejects.toMatchObject({
      type: MedusaError.Types.UNEXPECTED_STATE,
      code: undefined,
      message: stringMatching(/^PayPal get order failed: 503 SERVICE_UNAVAILABLE/),
    });
    expect(logged).toEqual([]);
  });

  it('asks PayPal for an unmarked session whose PayPal order went past payment', async () => {
    const calls = mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service } = createService();

    await expect(service.deletePayment({ data: sessionData({ status: 'COMPLETED' }) })).rejects.toThrow(
      'PayPal get order failed: 503',
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  it.each([
    ['CREATED', recordedOrder('CREATED')],
    ['PAYER_ACTION_REQUIRED', recordedOrder('PAYER_ACTION_REQUIRED')],
    ['APPROVED', order('APPROVED')],
  ])('does nothing for a %s order without authorization', async (_status, body) => {
    const calls = mockPayPal(getOrder({ body }));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: marked })).toEqual({ data: marked });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
    expect(logged).toEqual([]);
  });

  it('does nothing without a PayPal order id', async () => {
    const calls = mockPayPal({});
    const { service, logged } = createService();

    await service.deletePayment({ data: {} });

    expect(calls).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('voids an active authorization so it is not orphaned', async () => {
    const calls = mockPayPal({
      ...getOrder({ body: order('COMPLETED', authorizedPayments) }),
      'POST /v2/payments/authorizations/AUTH1/void': { status: 204 },
    });
    const { service, logged } = createService();

    await service.deletePayment({ data: marked });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/void',
    ]);
    expect(calls[1]?.headers['paypal-request-id']).toMatch(/^payses_1-void-[0-9a-f-]{36}$/);
    expect(logged).toEqual([stringContaining('Voided authorization AUTH1')]);
  });

  it.each(['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED'])(
    'refuses to delete the session and alerts when PayPal holds a %s capture',
    async (status) => {
      const payments = { ...authorizedPayments, captures: [captureOf(status)] };
      const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
      const { service, logged } = createService();

      // Medusa's delete step ends the workflow with this error only for the code PAYMENT_SESSION_ALREADY_PAID
      await expect(service.deletePayment({ data: marked })).rejects.toMatchObject({
        type: MedusaError.Types.NOT_ALLOWED,
        code: MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
        message: `PayPal order ORDER1 holds capture CAP1 (${status}); this payment cannot be replaced while PayPal holds the money; do not pay again`,
      });

      expect(calls).toHaveLength(1);
      expect(logged[0]).toMatch(/^\[paypal\] ALERT delete /);
      expect(alertOf(logged)).toEqual({
        session_id: 'payses_1',
        paypal_order_id: 'ORDER1',
        authorization_id: 'AUTH1',
        capture_id: 'CAP1',
      });
    },
  );

  it('refuses to delete the session and alerts while PayPal reviews the authorization', async () => {
    const payments = { authorizations: [authorizationAged('AUTH1', 0, 'PENDING')] };
    const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: marked })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      code: MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
      message:
        'PayPal order ORDER1 holds authorization AUTH1 (PENDING); this payment cannot be replaced while PayPal holds the money; do not pay again',
    });

    expect(calls).toHaveLength(1);
    expect(logged).toHaveLength(1);
    expect(alertOf(logged)).toEqual({ session_id: 'payses_1', paypal_order_id: 'ORDER1', authorization_id: 'AUTH1' });
  });

  it.each(['DENIED', 'VOIDED'])('deletes the session of a %s authorization without void or alert', async (status) => {
    const payments = { authorizations: [authorizationAged('AUTH1', 0, status)] };
    const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: marked })).toEqual({ data: marked });
    expect({ calls: calls.length, logged }).toEqual({ calls: 1, logged: [] });
  });

  it.each(['REFUNDED', 'DECLINED', 'FAILED'])('deletes the session of a %s capture', async (status) => {
    mockPayPal(getOrder({ body: order('COMPLETED', { captures: [captureOf(status)] }) }));
    const { service } = createService();

    expect(await service.deletePayment({ data: marked })).toEqual({ data: marked });
  });

  it('does not alert for a refunded capture', async () => {
    mockPayPal(getOrder({ body: order('COMPLETED', { captures: [captureOf('REFUNDED')] }) }));
    const { service, logged } = createService();

    await service.deletePayment({ data: marked });

    expect(logged).toEqual([]);
  });

  it('refuses to delete the session when PayPal cannot say whether it holds money', async () => {
    mockPayPal(getOrder({ status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: marked })).rejects.toThrow(
      'PayPal get order failed: 500 INTERNAL_SERVER_ERROR (debug id debug1)',
    );
    expect(logged).toEqual([]);
  });

  // An order the buyer never approved answers like this once PayPal has let it expire
  it('deletes the session of an order PayPal no longer knows', async () => {
    const calls = mockPayPal(getOrder(recordedReply('order-created', 'get order unknown')));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: marked })).toEqual({ data: marked });
    expect({ calls: calls.length, logged }).toEqual({ calls: 1, logged: [] });
  });

  // a proxy's 404 says nothing about the order; deleting the session could leave PayPal's money without one
  it('keeps the session when a 404 that is not from PayPal comes back', async () => {
    mockPayPal({});
    const proxied = globalThis.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/v2/checkout/orders/ORDER1')) return proxied(url, init);
      reads += 1;
      return new Response('<html>Not Found</html>', { status: 404 });
    });
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: marked })).rejects.toThrow(
      'PayPal get order failed: 404 INVALID_JSON_RESPONSE',
    );
    expect({ reads, logged }).toEqual({ reads: 1, logged: [] });
  });

  it('alerts instead of throwing when the void fails', async () => {
    mockPayPal({
      ...getOrder({ body: order('COMPLETED', authorizedPayments) }),
      'POST /v2/payments/authorizations/AUTH1/void': recordedReply('void-authorization', 'void again'),
      'GET /v2/payments/authorizations/AUTH1': recordedReply('order-created', 'get order unknown'),
    });
    const { service, logged, emitted } = createService();

    await service.deletePayment({ data: marked });

    expect(alertOf(logged)).toMatchObject({ paypal_order_id: 'ORDER1' });
    expect(z.looseObject({ error: z.string() }).parse(alertOf(logged)).error).toContain('PayPal void failed: 422');
    expect(emitted).toEqual([]);
  });
});

describe('retrievePayment', () => {
  it('returns the payment data with the live order status, not the PayPal order', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('APPROVED') } });
    const { service } = createService();

    expect(await service.retrievePayment({ data: sessionData() })).toEqual({
      data: sessionData({ status: 'APPROVED' }),
    });
  });
});

describe('getPaymentStatus', () => {
  it.each([
    ['CREATED', recordedOrder('CREATED'), 'pending'],
    ['APPROVED', order('APPROVED'), 'pending'],
    ['PAYER_ACTION_REQUIRED', recordedOrder('PAYER_ACTION_REQUIRED'), 'requires_more'],
    ['VOIDED', order('VOIDED'), 'canceled'],
    ['COMPLETED', order('COMPLETED', authorizedPayments), 'authorized'],
    ['COMPLETED', order('COMPLETED', capturedPayments), 'captured'],
    ['COMPLETED', order('COMPLETED', { authorizations: [authorizationOf('VOIDED')] }), 'canceled'],
  ])('maps %s to the Medusa status', async (_status, body, expected) => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body } });
    const { service } = createService();

    expect(await service.getPaymentStatus({ data: sessionData() })).toEqual({ status: expected });
  });

  it('throws when PayPal fails instead of reporting pending', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { status: 503 } });
    const { service } = createService();

    await expect(service.getPaymentStatus({ data: sessionData() })).rejects.toMatchObject({
      message: 'PayPal get order failed: 503 UNKNOWN',
    });
  });
});

describe('PayPal endpoints used by the provider', () => {
  type Operation = [
    string,
    Record<string, { status?: number; body?: unknown }>,
    (service: PayPalProviderService) => unknown,
  ];
  const verified = { 'POST /v1/notifications/verify-webhook-signature': { body: VERIFIED } };
  const authorizedOrder = { 'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED', authorizedPayments) } };
  const authorization = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });
  const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');

  it.each<Operation>([
    [
      'initiatePayment',
      createOrder,
      (s) => s.initiatePayment({ amount: 1, currency_code: 'EUR', data: { session_id: 's' } }),
    ],
    [
      'authorizePayment',
      {
        'GET /v2/checkout/orders/ORDER1': { body: order('APPROVED') },
        'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
      },
      (s) => s.authorizePayment({ data: sessionData() }),
    ],
    [
      'capturePayment',
      {
        ...authorizedOrder,
        'POST /v2/payments/authorizations/AUTH1/capture': { body: recordedBody('authorize-capture-refund', 'capture') },
      },
      (s) => s.capturePayment({ data: authorization }),
    ],
    [
      'refundPayment',
      {
        ...capturedOrderRoute(),
        'POST /v2/payments/captures/CAP1/refund': { body: recordedBody('authorize-capture-refund', 'refund') },
      },
      (s) =>
        s.refundPayment({ amount: 3, data: sessionData({ capture_id: 'CAP1' }), context: { idempotency_key: 'k1' } }),
    ],
    [
      'cancelPayment',
      { ...authorizedOrder, 'POST /v2/payments/authorizations/AUTH1/void': { status: 204 } },
      (s) => s.cancelPayment({ data: authorization, context: { idempotency_key: 'pay_1' } }),
    ],
    [
      'deletePayment',
      { ...authorizedOrder, 'POST /v2/payments/authorizations/AUTH1/void': { status: 204 } },
      (s) => s.deletePayment({ data: authorization }),
    ],
    ['getPaymentStatus', authorizedOrder, (s) => s.getPaymentStatus({ data: sessionData() })],
    ['retrievePayment', authorizedOrder, (s) => s.retrievePayment({ data: sessionData() })],
    [
      'updatePayment',
      { ...authorizedOrder, 'PATCH /v2/checkout/orders/ORDER1': updated },
      (s) => s.updatePayment({ amount: 20, currency_code: 'EUR', data: sessionData() }),
    ],
    [
      'getWebhookActionAndData',
      verified,
      (s) =>
        s.getWebhookActionAndData({
          data: event,
          rawData: JSON.stringify(event),
          headers: {
            'paypal-auth-algo': 'SHA256withRSA',
            'paypal-cert-url': 'https://api.paypal.com/cert.pem',
            'paypal-transmission-id': 'tx1',
            'paypal-transmission-sig': 'sig1',
            'paypal-transmission-time': '2026-01-01T00:00:00Z',
          },
        }),
    ],
  ])('never uses the Transaction Search in %s', async (_name, routes, run) => {
    const calls = mockPayPal(routes);
    const { service } = createService();

    await run(service);

    expect({
      asked: calls.length > 0,
      searches: calls.filter((call) => call.path.startsWith('/v1/reporting/')),
    }).toEqual({
      asked: true,
      searches: [],
    });
  });
});

describe('validateOptions', () => {
  const valid = { client_id: 'a', client_secret: 'b', webhook_id: 'c' };

  it('accepts a valid set', () => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment: 'production' })).not.toThrow();
  });

  it.each(['client_id', 'client_secret', 'webhook_id'])('names the missing option %s', (name) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, [name]: undefined })).toThrow(name);
  });

  it('rejects an unknown environment', () => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment: 'live' })).toThrow('environment');
  });
});
