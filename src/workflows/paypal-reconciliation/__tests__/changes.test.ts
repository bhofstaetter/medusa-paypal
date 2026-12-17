import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../../providers/paypal/_testing';
import {
  ENV,
  HOURS_AGO,
  emptyHistory,
  historyRoute,
  NOW,
  outcomesOf,
  paymentRow,
  searchRoute,
  sessionRow,
  setup,
  withCapturedOrder,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

vi.mock('@medusajs/medusa/core-flows', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refundPaymentWorkflow: () => ({ run: async () => ({}) }),
}));

const SESSION = 'payses_1';
// Outside every window that reads sessions without Transaction Search: older than 30 days, not in this hour of the week
const OLD = HOURS_AGO(100 * 24 + 5).toISOString();
const ORDER_PATH = 'GET /v2/checkout/orders/ORDER1';

const transaction = (info: Record<string, unknown>) => ({
  transaction_info: {
    transaction_id: 'TX1',
    transaction_event_code: 'T0006',
    transaction_initiation_date: HOURS_AGO(3).toISOString(),
    transaction_updated_date: HOURS_AGO(3).toISOString(),
    transaction_amount: { currency_code: 'EUR', value: '10.00' },
    transaction_status: 'S',
    custom_field: SESSION,
    ...info,
  },
});
const paypalOrder = (payments: object) => ({
  body: { id: 'ORDER1', status: 'COMPLETED', purchase_units: [{ custom_id: SESSION, payments }] },
});
const money = (value: string) => ({ currency_code: 'EUR', value });
const captureOf = (status: string) => ({
  id: 'CAP1',
  status,
  amount: money('10.00'),
  create_time: HOURS_AGO(3).toISOString(),
});
const capturedPayment = (overrides: Record<string, unknown> = {}) =>
  paymentRow({ created_at: OLD, captured_at: OLD, ...overrides });
const authorizedPayment = paymentRow({ created_at: OLD });

async function reconcile(row: Record<string, unknown>, transactions: object[], routes: Record<string, object>) {
  const world = setup([sessionRow({ created_at: OLD, status: 'authorized', ...row })], {});
  const calls = mockPayPal({
    [searchRoute()]: { body: { transaction_details: transactions, total_pages: 1 } },
    ...emptyHistory,
    ...routes,
  });
  await reconcilePayPalPayments(world.container, ENV, NOW);
  return {
    outcomes: outcomesOf(world.logs),
    logs: world.logs,
    paths: calls.map(({ method, path }) => `${method} ${path}`),
  };
}

describe('changes Transaction Search shows for sessions no other window reads', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, object, string[]]>([
    [
      'a capture declined at PayPal: capture-missing-at-paypal',
      { payment: capturedPayment(), ...withOrder },
      { transaction_status: 'D' },
      { captures: [captureOf('DECLINED')] },
      ['capture-missing-at-paypal'],
    ],
    [
      'a capture in PayPal of a payment Medusa shows authorized: capture-not-recorded',
      { payment: authorizedPayment, ...withOrder },
      {},
      { captures: [captureOf('COMPLETED')] },
      ['capture-not-recorded'],
    ],
    [
      'a capture of a canceled payment: capture-after-cancel',
      { payment: paymentRow({ created_at: OLD, canceled_at: OLD }), ...withOrder },
      {},
      { captures: [captureOf('COMPLETED')] },
      ['capture-after-cancel'],
    ],
    [
      'a void at PayPal of a payment Medusa shows authorized: authorization-lost-at-paypal',
      { payment: authorizedPayment, ...withOrder },
      { transaction_event_code: 'T1302', transaction_status: 'V' },
      { authorizations: [{ id: 'AUTH1', status: 'VOIDED', create_time: OLD }] },
      ['authorization-lost-at-paypal'],
    ],
    [
      'a capture of a session without order: capture-without-order',
      { payment: null },
      {},
      { captures: [captureOf('COMPLETED')] },
      ['capture-without-order'],
    ],
    [
      'a pending capture of a session without order: payment-pending-without-order',
      { payment: null },
      { transaction_status: 'P' },
      { captures: [captureOf('PENDING')] },
      ['payment-pending-without-order'],
    ],
    [
      'a capture of an order without payment: payment-not-recorded',
      { payment: null, ...withOrder },
      {},
      { captures: [captureOf('COMPLETED')] },
      ['payment-not-recorded'],
    ],
    [
      'a capture whose Medusa capture is not on the order: capture-without-order-transaction',
      {
        payment: capturedPayment({ captures: [{ id: 'capt_1', created_at: HOURS_AGO(3).toISOString() }] }),
        ...withOrder,
      },
      {},
      { captures: [captureOf('COMPLETED')] },
      ['capture-without-order-transaction'],
    ],
    [
      'a refund made in PayPal: recorded in Medusa',
      { payment: capturedPayment(), ...withOrder },
      { transaction_id: 'REF1', transaction_event_code: 'T1107' },
      {
        captures: [captureOf('PARTIALLY_REFUNDED')],
        refunds: [{ id: 'REF1', status: 'COMPLETED', amount: money('2.00') }],
      },
      ['info'],
    ],
  ])('reads the PayPal order for %s', async (_name, row, info, payments, outcomes) => {
    const result = await reconcile(row, [transaction(info)], { [ORDER_PATH]: paypalOrder(payments) });

    expect({ outcomes: result.outcomes, read: result.paths.includes(ORDER_PATH) }).toEqual({ outcomes, read: true });
  });

  it('voids an authorization of a session without order: authorization-without-order', async () => {
    const result = await reconcile(
      { payment: null },
      [transaction({ transaction_event_code: 'T1300', transaction_status: 'P' })],
      {
        [ORDER_PATH]: paypalOrder({ authorizations: [{ id: 'AUTH1', status: 'CREATED', create_time: OLD }] }),
        'POST /v2/payments/authorizations/AUTH1/void': { status: 204 },
      },
    );

    expect(result.logs).toEqual([
      'info [paypal] reconciliation voided authorization AUTH1 of session payses_1: no Medusa order exists',
    ]);
  });

  it('finds the session of a Medusa refund that failed at PayPal through its capture: refund-missing-at-paypal', async () => {
    const refund = transaction({
      transaction_id: 'REF1',
      transaction_event_code: 'T1107',
      transaction_status: 'D',
      custom_field: 'medusa-refund.ref_1',
      paypal_reference_id: 'CAP1',
    });
    const result = await reconcile(
      {
        payment: capturedPayment({ data: { capture_id: 'CAP1' }, refunds: [{ amount: 5, idempotency_key: 'ref_1' }] }),
        ...withCapturedOrder,
      },
      [refund],
      {
        [ORDER_PATH]: paypalOrder({
          captures: [captureOf('COMPLETED')],
          refunds: [{ id: 'REF1', status: 'FAILED', amount: money('5.00') }],
        }),
      },
    );

    expect({ outcomes: result.outcomes, paths: result.paths }).toEqual({
      outcomes: ['refund-missing-at-paypal'],
      paths: [searchRoute(), historyRoute(), ORDER_PATH, ORDER_PATH],
    });
  });

  it('reads the PayPal order for a change the history slice of this hour shows', async () => {
    const world = setup(
      [sessionRow({ created_at: OLD, status: 'authorized', payment: authorizedPayment, ...withOrder })],
      {},
    );
    const calls = mockPayPal({
      [searchRoute()]: { body: { page: 1, total_items: 0, total_pages: 0 } },
      [historyRoute()]: { body: { transaction_details: [transaction({})], total_pages: 1 } },
      [ORDER_PATH]: paypalOrder({ captures: [captureOf('COMPLETED')] }),
    });

    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect(outcomesOf(world.logs)).toEqual(['capture-not-recorded']);
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toContain(ORDER_PATH);
  });

  it('leaves a row whose reference no session has to the other windows', async () => {
    const refund = transaction({
      transaction_event_code: 'T1107',
      transaction_status: 'D',
      custom_field: 'medusa-refund.ref_1',
      paypal_reference_id: 'CAP9',
    });
    const result = await reconcile(
      { payment: capturedPayment({ data: { capture_id: 'CAP1' } }), ...withCapturedOrder },
      [refund],
      {},
    );

    expect({ logs: result.logs, paths: result.paths }).toEqual({ logs: [], paths: [searchRoute(), historyRoute()] });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['a capture of a captured payment on its order', { payment: capturedPayment(), ...withOrder }, {}],
    [
      'a refund already recorded in Medusa',
      { payment: capturedPayment({ refunds: [{ amount: 2, idempotency_key: 'paypal-refund:REF1' }] }), ...withOrder },
      { transaction_id: 'REF1', transaction_event_code: 'T1107' },
    ],
    [
      'a refund made by Medusa',
      { payment: capturedPayment({ data: { capture_id: 'CAP1', paypal_refund_ids: ['TX1'] } }), ...withOrder },
      { transaction_event_code: 'T1107', custom_field: 'medusa-refund.ref_1', paypal_reference_id: 'CAP1' },
    ],
    [
      'the void of a canceled payment',
      { payment: paymentRow({ created_at: OLD, canceled_at: OLD }), ...withOrder },
      { transaction_event_code: 'T1302', transaction_status: 'V' },
    ],
  ])('does not read the PayPal order for %s', async (_name, row, info) => {
    const result = await reconcile(row, [transaction(info)], {});

    expect({ logs: result.logs, paths: result.paths }).toEqual({ logs: [], paths: [searchRoute(), historyRoute()] });
  });

  it('reads the PayPal order once for several unexplained transactions of one session', async () => {
    const result = await reconcile(
      { payment: authorizedPayment, ...withOrder },
      [
        transaction({}),
        transaction({ transaction_id: 'TX2', transaction_event_code: 'T1302', transaction_status: 'V' }),
      ],
      {
        [ORDER_PATH]: paypalOrder({
          authorizations: [{ id: 'AUTH1', status: 'CREATED', create_time: HOURS_AGO(3).toISOString() }],
        }),
      },
    );

    expect({ logs: result.logs, paths: result.paths }).toEqual({
      logs: [],
      paths: [searchRoute(), historyRoute(), ORDER_PATH],
    });
  });
});
