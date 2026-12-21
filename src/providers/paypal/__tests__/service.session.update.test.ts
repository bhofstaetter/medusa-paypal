import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal, sessionData, stringContaining } from '../_testing';
import { recordedOrder, recordedReply } from './recorded';
import { bodyOf } from './sent';

afterEach(() => vi.unstubAllGlobals());

const updated = recordedReply('order-created', 'update amount #2');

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
