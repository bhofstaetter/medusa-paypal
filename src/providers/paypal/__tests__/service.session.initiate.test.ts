import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal, sessionData, stringContaining } from '../_testing';
import { recordedBody, recordedOrder, recordedReply } from './recorded';
import { sentField } from './sent';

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
