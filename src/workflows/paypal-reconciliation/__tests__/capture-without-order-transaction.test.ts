import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ENV,
  NOW,
  capture,
  paymentRow,
  paymentStateOf,
  paypalOrder,
  refund,
  sessionRow,
  sessionStateOf,
  setup,
  withCapturedOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { HEAL_AFTER_MS, classify } from '../lib/classify';
import type { PayPalRefund, SessionState } from '../lib/types';

const KIND = 'capture-without-order-transaction';
const agoMs = (ms: number) => new Date(NOW.getTime() - ms);
const HOUR = 60 * 60 * 1000;

type MedusaPaymentState = NonNullable<SessionState['payment']>;

const paymentOf = (overrides: Partial<MedusaPaymentState> = {}) =>
  paymentStateOf({ capture_rows: [{ id: 'capt_1', created_at: agoMs(HEAL_AFTER_MS + 1) }], ...overrides });
const sessionOf = (overrides: Partial<SessionState> = {}) => sessionStateOf({ payment: paymentOf(), ...overrides });
const sessionWithRows = (...rows: MedusaPaymentState['capture_rows']) =>
  sessionOf({ payment: paymentOf({ capture_rows: rows }) });
const paypalCaptureOf = (status: string, refunds: PayPalRefund[] = []) =>
  paypalOrder({ captures: [capture(status, '10.50')], refunds });
const findingsOf = (session: SessionState) => classify(session, paypalCaptureOf('COMPLETED'), NOW);
const capturedRow = { id: 'capt_1', created_at: agoMs(5 * HOUR).toISOString() };

describe('capture-without-order-transaction', () => {
  it('reports a capture row without an order transaction older than one hour', () => {
    expect(findingsOf(sessionOf())).toEqual([KIND]);
  });

  it('reports a capture of a payment link', () => {
    expect(findingsOf(sessionOf({ payment_link: true }))).toEqual([KIND]);
  });

  it('does not report a capture row exactly one hour old', () => {
    const rows = [{ id: 'capt_1', created_at: agoMs(HEAL_AFTER_MS) }];

    expect(findingsOf(sessionWithRows(...rows))).toEqual([]);
  });

  it('does not report a capture row younger than one hour', () => {
    expect(findingsOf(sessionWithRows({ id: 'capt_1', created_at: agoMs(HEAL_AFTER_MS - 1) }))).toEqual([]);
  });

  it('does not report a capture row with a matching capture transaction', () => {
    expect(findingsOf(sessionOf({ order_capture_ids: ['capt_1'] }))).toEqual([]);
  });

  it('does not report a partly refunded order whose capture transaction exists', () => {
    const session = sessionOf({ order_capture_ids: ['capt_1'], payment: paymentOf({ refunded_amount: 3 }) });

    expect(classify(session, paypalCaptureOf('PARTIALLY_REFUNDED', [refund('3.00')]), NOW)).toEqual([]);
  });

  it('does not report a canceled order', () => {
    expect(findingsOf(sessionOf({ order_canceled: true }))).not.toContain(KIND);
  });

  it('does not report a canceled payment', () => {
    expect(findingsOf(sessionOf({ payment: paymentOf({ canceled_at: agoMs(2 * HOUR) }) }))).not.toContain(KIND);
  });

  it('does not report an order without a capture row', () => {
    expect(findingsOf(sessionWithRows())).toEqual([]);
  });

  it('reports exactly once when several captures exist and one lacks its transaction', () => {
    const rows = [
      { id: 'capt_1', created_at: agoMs(2 * HOUR) },
      { id: 'capt_2', created_at: agoMs(2 * HOUR) },
      { id: 'capt_3', created_at: agoMs(3 * HOUR) },
    ];

    expect(findingsOf({ ...sessionWithRows(...rows), order_capture_ids: ['capt_1', 'capt_3'] })).toEqual([KIND]);
  });

  it('does not report a capture row without created_at', () => {
    expect(findingsOf(sessionWithRows({ id: 'capt_1', created_at: null }))).toEqual([]);
  });

  it('does not report a capture row of a payment without an order', () => {
    expect(findingsOf(sessionOf({ order_id: null }))).not.toContain(KIND);
  });

  it('reports a partly refunded PayPal capture without order transaction', () => {
    expect(classify(sessionOf(), paypalCaptureOf('PARTIALLY_REFUNDED'), NOW)).toEqual([KIND]);
  });

  it('does not report a pending PayPal capture', () => {
    expect(classify(sessionOf(), paypalCaptureOf('PENDING'), NOW)).not.toContain(KIND);
  });

  it('does not report a capture row of a payment Medusa has not captured', () => {
    expect(findingsOf(sessionOf({ payment: paymentOf({ captured_at: null }) }))).not.toContain(KIND);
  });

  it('does not report when PayPal refunded the capture completely', () => {
    expect(classify(sessionOf(), paypalCaptureOf('REFUNDED'), NOW)).not.toContain(KIND);
  });

  it('does not report when PayPal holds no settled capture', () => {
    expect(classify(sessionOf(), paypalCaptureOf('DECLINED'), NOW)).toEqual(['capture-missing-at-paypal']);
  });
});

describe('reconcilePayPalPayments with a capture without order transaction', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('logs the alert and emits an alert event with capture id and the full amount', async () => {
    const payment = paymentRow({
      captured_at: agoMs(4 * HOUR).toISOString(),
      captures: [capturedRow],
    });
    const row = sessionRow({
      payment,
      payment_collection: { order: { id: 'order_1', transactions: [{ reference: 'refund', reference_id: 'capt_1' }] } },
    });
    const { container, logs, events, fetchStub } = setup([row], {
      ORDER1: paypalOrder({ captures: [capture('COMPLETED', '10.50', 5)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV, NOW);

    expect(logs.some((entry) => entry.includes(`ALERT reconciliation ${KIND}`))).toBe(true);
    expect(events).toMatchObject([
      { data: { kind: KIND, amount: { currency_code: 'EUR', value: '10.50' }, ids: { capture_id: 'CAP1' } } },
    ]);
  });

  it('stays silent when the order carries the capture transaction', async () => {
    const payment = paymentRow({ captured_at: agoMs(4 * HOUR).toISOString(), captures: [capturedRow] });
    const { container, logs, fetchStub } = setup([sessionRow({ payment, ...withCapturedOrder })], {
      ORDER1: paypalOrder({ captures: [capture('COMPLETED', '10.50', 5)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV, NOW);

    expect(logs.filter((entry) => entry.includes('ALERT'))).toEqual([]);
  });
});
