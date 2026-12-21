import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PayPalApiError } from '../../../providers/paypal/client';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  canceledOrderSince,
  capture,
  outcomesOf,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

const databaseDown = () => new MedusaError(MedusaError.Types.DB_ERROR, 'database down');
const openAuthorization = paypalOrder({ authorizations: [authorization('CREATED', 5)] });
// A capture row of Medusa's own payment table, not a PayPal payload
const medusaCaptureRow = { id: 'capt_1', created_at: HOURS_AGO(0.1).toISOString() };
const canceledRow = (hours = 2, overrides: Record<string, unknown> = {}) =>
  sessionRow({ payment: paymentRow(), ...canceledOrderSince(hours), ...overrides });

afterEach(() => {
  vi.unstubAllGlobals();
});

async function reconcile(
  row: Record<string, unknown>,
  order: object,
  cancelPayment?: (id: string) => Promise<void>,
  beforeVoid?: () => void,
) {
  const world = setup([row], { ORDER1: order }, cancelPayment);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/v2/checkout/orders/')) {
      beforeVoid?.();
    }
    return world.fetchStub(url, init);
  });
  await reconcilePayPalPayments(world.container, ENV, NOW);
  return world;
}

describe('voiding the authorization of a canceled order', () => {
  it('voids an open authorization through the payment module and reports nothing', async () => {
    const { canceled, events, logs } = await reconcile(canceledRow(), openAuthorization);

    expect({ canceled, events, outcomes: outcomesOf(logs) }).toEqual({
      canceled: ['pay_1'],
      events: [],
      outcomes: ['info'],
    });
  });

  it('voids the open authorization of a payment link on a canceled order', async () => {
    const row = canceledRow(2, {
      payment_collection: {
        metadata: { payment_link_token: 'token' },
        order: canceledOrderSince(2).payment_collection.order,
      },
    });

    const { canceled } = await reconcile(row, openAuthorization);

    expect(canceled).toEqual(['pay_1']);
  });

  it('does nothing for an order that is not canceled', async () => {
    const { canceled, events } = await reconcile(
      sessionRow({ payment: paymentRow(), ...withOrder }),
      openAuthorization,
    );

    expect({ canceled, events }).toEqual({ canceled: [], events: [] });
  });

  it('only logs while the cancel is younger than an hour', async () => {
    const { canceled, events, logs } = await reconcile(canceledRow(0.9), openAuthorization);

    expect({ canceled, events, outcomes: outcomesOf(logs) }).toEqual({ canceled: [], events: [], outcomes: ['info'] });
  });

  const withCaptureRows = (...rows: object[]) => canceledRow(2, { payment: { ...paymentRow(), captures: rows } });

  it('does not void and stays quiet while the newest capture row is younger than an hour', async () => {
    const row = withCaptureRows(
      { id: 'capt_0', created_at: HOURS_AGO(5).toISOString() },
      { id: 'capt_1', created_at: HOURS_AGO(0.5).toISOString() },
    );

    const { canceled, events } = await reconcile(row, openAuthorization);

    expect({ canceled, events }).toEqual({ canceled: [], events: [] });
  });

  it.each([
    ['older than an hour', { id: 'capt_1', created_at: HOURS_AGO(1.5).toISOString() }],
    ['without a readable time', { id: 'capt_1' }],
  ])('alerts and never voids when a capture row is %s', async (_name, rowOfCapture) => {
    const { canceled, events } = await reconcile(withCaptureRows(rowOfCapture), openAuthorization);

    expect(canceled).toEqual([]);
    expect(events).toMatchObject([{ data: { kind: 'canceled-order-authorization-open' } }]);
  });

  it.each([
    [
      'canceled without canceled_at',
      canceledRow(2, { payment_collection: { order: { id: 'order_1', status: 'canceled', canceled_at: null } } }),
    ],
    [
      'canceled_at without the canceled status',
      canceledRow(2, {
        payment_collection: { order: { id: 'order_1', status: 'pending', canceled_at: HOURS_AGO(2).toISOString() } },
      }),
    ],
  ])('alerts instead of voiding an order %s', async (_name, row) => {
    const { canceled, events } = await reconcile(row, openAuthorization);

    expect(canceled).toEqual([]);
    expect(events).toMatchObject([{ data: { kind: 'canceled-order-authorization-open' } }]);
  });

  it.each(['PENDING', 'COMPLETED'])('never voids when PayPal holds a %s capture', async (status) => {
    const order = paypalOrder({ authorizations: [authorization('CREATED', 5)], captures: [capture(status, '10.50')] });

    const { canceled } = await reconcile(canceledRow(), order);

    expect(canceled).toEqual([]);
  });

  it('alerts instead of voiding a PENDING authorization', async () => {
    const { canceled, events } = await reconcile(
      canceledRow(),
      paypalOrder({ authorizations: [authorization('PENDING', 5)] }),
    );

    expect({ canceled, count: events.length }).toEqual({ canceled: [], count: 1 });
  });

  it('alerts instead of voiding when the PayPal order holds several authorizations', async () => {
    const order = paypalOrder({
      authorizations: [authorization('CREATED', 90), { ...authorization('CREATED', 5), id: 'AUTH2' }],
    });

    const { canceled, events } = await reconcile(canceledRow(), order);

    expect({ canceled, count: events.length }).toEqual({ canceled: [], count: 1 });
  });

  it.each([
    ['the order is restored', (row: Record<string, unknown>) => Object.assign(row, withOrder)],
    [
      'the payment is captured',
      (row: Record<string, unknown>) =>
        Object.assign(row, { payment: paymentRow({ captured_at: HOURS_AGO(1).toISOString() }) }),
    ],
    [
      'the payment is canceled',
      (row: Record<string, unknown>) =>
        Object.assign(row, { payment: paymentRow({ canceled_at: HOURS_AGO(1).toISOString() }) }),
    ],
    ['the payment disappears', (row: Record<string, unknown>) => Object.assign(row, { payment: null })],
    [
      'a capture row appears',
      (row: Record<string, unknown>) =>
        Object.assign(row, {
          payment: { ...paymentRow(), captures: [medusaCaptureRow] },
        }),
    ],
  ])('neither voids nor alerts when %s between the first read and the void', async (_name, change) => {
    const row = canceledRow();
    let changed = false;
    const { canceled, events } = await reconcile(row, openAuthorization, undefined, () => {
      if (!changed) {
        changed = true;
        change(row);
      }
    });

    expect({ canceled, events }).toEqual({ canceled: [], events: [] });
  });

  it('alerts when the session cannot be read again', async () => {
    const row = canceledRow();
    let changed = false;
    const { canceled, events } = await reconcile(row, openAuthorization, undefined, () => {
      if (!changed) {
        changed = true;
        row['id'] = 'payses_other';
      }
    });

    expect(canceled).toEqual([]);
    expect(events).toMatchObject([{ data: { kind: 'canceled-order-authorization-open' } }]);
  });

  it.each([
    ['the PayPal void is refused', new PayPalApiError('void', 422, ['PREVIOUSLY_CAPTURED'])],
    ['the PayPal order cannot be read', new PayPalApiError('get order', 503, ['UNKNOWN'])],
    ['the payment module fails', databaseDown()],
  ])('alerts when %s', async (_name, failure) => {
    const { events } = await reconcile(canceledRow(), openAuthorization, () => Promise.reject(failure));

    expect(events).toMatchObject([{ data: { kind: 'canceled-order-authorization-open' } }]);
  });

  it('keeps reconciling the other sessions after a failed void', async () => {
    const second = canceledRow(2, {
      id: 'payses_2',
      data: { paypal_order_id: 'ORDER2' },
      payment: paymentRow({ id: 'pay_2' }),
    });
    const world = setup(
      [canceledRow(), second],
      { ORDER1: openAuthorization, ORDER2: { ...openAuthorization, id: 'ORDER2' } },
      (id) => (id === 'pay_1' ? Promise.reject(databaseDown()) : Promise.resolve()),
    );
    vi.stubGlobal('fetch', world.fetchStub);

    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect(world.canceled).toEqual(['pay_1', 'pay_2']);
  });

  it('has no effect on a second run once the payment is canceled', async () => {
    const row = canceledRow();
    const world = setup([row], { ORDER1: openAuthorization }, () => {
      Object.assign(row, { payment: paymentRow({ canceled_at: NOW.toISOString() }) });
      return Promise.resolve();
    });
    vi.stubGlobal('fetch', world.fetchStub);

    await reconcilePayPalPayments(world.container, ENV, NOW);
    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect({ canceled: world.canceled, events: world.events }).toEqual({ canceled: ['pay_1'], events: [] });
  });
});
