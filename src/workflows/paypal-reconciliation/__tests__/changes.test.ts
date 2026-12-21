import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  recordedBody,
  recordedSearchPage,
  refundOf,
  transactionOf,
  mockPayPal,
  payPalRefund,
} from '../../../providers/paypal/_testing';
import {
  ENV,
  HOURS_AGO,
  authorization,
  capture,
  paypalOrder as paypalOrderOf,
  emptyHistory,
  historyRoute,
  NOW,
  ORDER_PATH,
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
  refundPaymentWorkflow: () => ({ run: () => Promise.resolve({}) }),
}));

const SESSION = 'payses_1';
const OUTSIDE_HOURLY_WINDOWS_HOURS = 100 * 24 + 5;
const OUTSIDE_HOURLY_WINDOWS = HOURS_AGO(OUTSIDE_HOURLY_WINDOWS_HOURS).toISOString();

const transaction = (code = 'T0006', status = 'S', info: Record<string, unknown> = {}) => ({
  transaction_info: {
    ...transactionOf(code, status),
    transaction_id: 'TX1',
    transaction_initiation_date: HOURS_AGO(3).toISOString(),
    transaction_updated_date: HOURS_AGO(3).toISOString(),
    transaction_amount: { currency_code: 'EUR', value: '10.00' },
    custom_field: SESSION,
    ...info,
  },
});
const paypalOrder = (payments: Parameters<typeof paypalOrderOf>[0]) => ({ body: paypalOrderOf(payments) });
const money = (value: string) => ({ currency_code: 'EUR', value });
const captureOf = (status: string) => capture(status, undefined, 3);
const capturedPayment = (overrides: Record<string, unknown> = {}) =>
  paymentRow({ created_at: OUTSIDE_HOURLY_WINDOWS, captured_at: OUTSIDE_HOURLY_WINDOWS, ...overrides });
// A capture row of Medusa's own payment table, not a PayPal payload
const medusaCaptureRow = { id: 'capt_1', created_at: HOURS_AGO(3).toISOString() };
const authorizedPayment = paymentRow({ created_at: OUTSIDE_HOURLY_WINDOWS });

async function reconcile(
  row: Record<string, unknown>,
  transactions: { transaction_info: object }[],
  routes: Record<string, object>,
) {
  const world = setup([sessionRow({ created_at: OUTSIDE_HOURLY_WINDOWS, status: 'authorized', ...row })], {});
  const calls = mockPayPal({
    [searchRoute()]: { body: recordedSearchPage(transactions) },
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

  it.for<[string, Record<string, unknown>, Parameters<typeof transaction>, object, string[]]>([
    [
      'a capture declined at PayPal: capture-missing-at-paypal',
      { payment: capturedPayment(), ...withOrder },
      ['T0006', 'D'],
      { captures: [captureOf('DECLINED')] },
      ['capture-missing-at-paypal'],
    ],
    [
      'a capture in PayPal of a payment Medusa shows authorized: capture-not-recorded',
      { payment: authorizedPayment, ...withOrder },
      [],
      { captures: [captureOf('COMPLETED')] },
      ['capture-not-recorded'],
    ],
    [
      'a capture of a canceled payment: capture-after-cancel',
      {
        payment: paymentRow({ created_at: OUTSIDE_HOURLY_WINDOWS, canceled_at: OUTSIDE_HOURLY_WINDOWS }),
        ...withOrder,
      },
      [],
      { captures: [captureOf('COMPLETED')] },
      ['capture-after-cancel'],
    ],
    [
      'a void at PayPal of a payment Medusa shows authorized: authorization-lost-at-paypal',
      { payment: authorizedPayment, ...withOrder },
      ['T1302', 'V'],
      { authorizations: [authorization('VOIDED', OUTSIDE_HOURLY_WINDOWS_HOURS)] },
      ['authorization-lost-at-paypal'],
    ],
    [
      'a capture of a session without order: capture-without-order',
      { payment: null },
      [],
      { captures: [captureOf('COMPLETED')] },
      ['capture-without-order'],
    ],
    [
      'a pending capture of a session without order: payment-pending-without-order',
      { payment: null },
      ['T0006', 'P'],
      { captures: [captureOf('PENDING')] },
      ['payment-pending-without-order'],
    ],
    [
      'a capture of an order without payment: payment-not-recorded',
      { payment: null, ...withOrder },
      [],
      { captures: [captureOf('COMPLETED')] },
      ['payment-not-recorded'],
    ],
    [
      'a capture whose Medusa capture is not on the order: capture-without-order-transaction',
      {
        payment: capturedPayment({ captures: [medusaCaptureRow] }),
        ...withOrder,
      },
      [],
      { captures: [captureOf('COMPLETED')] },
      ['capture-without-order-transaction'],
    ],
    [
      'a refund made in PayPal: recorded in Medusa',
      { payment: capturedPayment(), ...withOrder },
      ['T1107', 'S', { transaction_id: 'REF1' }],
      {
        captures: [captureOf('PARTIALLY_REFUNDED')],
        refunds: [payPalRefund({ amount: money('2.00') })],
      },
      ['info'],
    ],
  ])('reads the PayPal order for %s', async ([_name, row, info, payments, outcomes]) => {
    const result = await reconcile(row, [transaction(...info)], { [ORDER_PATH]: paypalOrder(payments) });

    expect({ outcomes: result.outcomes, read: result.paths.includes(ORDER_PATH) }).toEqual({ outcomes, read: true });
  });

  it('voids an authorization of a session without order: authorization-without-order', async () => {
    const result = await reconcile({ payment: null }, [transaction('T1300', 'P')], {
      [ORDER_PATH]: paypalOrder({ authorizations: [authorization('CREATED', OUTSIDE_HOURLY_WINDOWS_HOURS)] }),
      'POST /v2/payments/authorizations/AUTH1/void': { status: 204 },
    });

    expect(result.logs).toEqual([
      'info [paypal] reconciliation voided authorization AUTH1 of session payses_1: no Medusa order exists',
    ]);
  });

  it('finds the session of a Medusa refund that failed at PayPal through its capture: refund-missing-at-paypal', async () => {
    const refund = transaction('T1107', 'D', {
      transaction_id: 'REF1',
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
          refunds: [{ ...refundOf('FAILED'), id: 'REF1', amount: money('5.00') }],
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
      [
        sessionRow({
          created_at: OUTSIDE_HOURLY_WINDOWS,
          status: 'authorized',
          payment: authorizedPayment,
          ...withOrder,
        }),
      ],
      {},
    );
    const calls = mockPayPal({
      [searchRoute()]: { body: recordedBody('transaction-search', 'search empty') },
      [historyRoute()]: { body: recordedSearchPage([transaction()]) },
      [ORDER_PATH]: paypalOrder({ captures: [captureOf('COMPLETED')] }),
    });

    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect(outcomesOf(world.logs)).toEqual(['capture-not-recorded']);
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toContain(ORDER_PATH);
  });

  it('leaves a row whose reference no session has to the other windows', async () => {
    const refund = transaction('T1107', 'D', {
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

  it.each<[string, Record<string, unknown>, Parameters<typeof transaction>]>([
    ['a capture of a captured payment on its order', { payment: capturedPayment(), ...withOrder }, []],
    [
      'a refund already recorded in Medusa',
      { payment: capturedPayment({ refunds: [{ amount: 2, idempotency_key: 'paypal-refund:REF1' }] }), ...withOrder },
      ['T1107', 'S', { transaction_id: 'REF1' }],
    ],
    [
      'a refund made by Medusa',
      { payment: capturedPayment({ data: { capture_id: 'CAP1', paypal_refund_ids: ['TX1'] } }), ...withOrder },
      ['T1107', 'S', { custom_field: 'medusa-refund.ref_1', paypal_reference_id: 'CAP1' }],
    ],
    [
      'the void of a canceled payment',
      {
        payment: paymentRow({ created_at: OUTSIDE_HOURLY_WINDOWS, canceled_at: OUTSIDE_HOURLY_WINDOWS }),
        ...withOrder,
      },
      ['T1302', 'V'],
    ],
  ])('does not read the PayPal order for %s', async (_name, row, info) => {
    const result = await reconcile(row, [transaction(...info)], {});

    expect({ logs: result.logs, paths: result.paths }).toEqual({ logs: [], paths: [searchRoute(), historyRoute()] });
  });

  it('reads the PayPal order once for several unexplained transactions of one session', async () => {
    const result = await reconcile(
      { payment: authorizedPayment, ...withOrder },
      [transaction(), transaction('T1302', 'V', { transaction_id: 'TX2' })],
      {
        [ORDER_PATH]: paypalOrder({
          authorizations: [authorization('CREATED', 3)],
        }),
      },
    );

    expect({ logs: result.logs, paths: result.paths }).toEqual({
      logs: [],
      paths: [searchRoute(), historyRoute(), ORDER_PATH],
    });
  });
});
