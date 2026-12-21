import { describe, expect, it } from 'vitest';

import { transactionOf as recordedTransactionOf } from '../../../providers/paypal/_testing';
import { paymentStateOf, sessionStateOf } from '../_testing';
import { HEAL_AFTER_MS } from '../lib/classify';
import { classifyTransactions, isExplainedBy, latestVersionsOf, sessionIdOf } from '../lib/transactions';
import type { SessionState, TransactionInfo } from '../lib/types';

const NOW = new Date('2026-01-10T12:00:00Z');
const agoMs = (ms: number) => new Date(NOW.getTime() - ms);
const SESSION = 'payses_01HZ1';

// A recorded Transaction Search row of that event code and status, placed on this test's session and time
const transactionOf = (code = 'T1300', status = 'S', overrides: Partial<TransactionInfo> = {}): TransactionInfo => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- recorded rows carry the fields of TransactionInfo
  ...(recordedTransactionOf(code, status) as TransactionInfo),
  transaction_id: 'TX1',
  transaction_initiation_date: agoMs(HEAL_AFTER_MS + 1).toISOString(),
  custom_field: SESSION,
  ...overrides,
});
const captureTransactionOf = (status = 'S', overrides: Partial<TransactionInfo> = {}) =>
  transactionOf('T0006', status, overrides);
const withoutField = (
  transaction: TransactionInfo,
  field: Exclude<keyof TransactionInfo, 'transaction_id'>,
): TransactionInfo => {
  const { [field]: _absent, ...rest } = transaction;
  return rest;
};
const NONE = new Set<string>();
const KNOWN = new Set([SESSION]);

describe('sessionIdOf', () => {
  it.each([SESSION, 'payses_abc'])('accepts %s', (customField) => {
    expect(sessionIdOf(transactionOf('T1300', 'S', { custom_field: customField }))).toBe(customField);
  });

  it('rejects a row without custom field', () => {
    expect(sessionIdOf(withoutField(transactionOf(), 'custom_field'))).toBeUndefined();
  });

  it.each(['', 'payses_', 'xpayses_1', 'payses_1-x', 'payses_1 ', 'ORDER-7'])('rejects %s', (customField) => {
    expect(sessionIdOf(transactionOf('T1300', 'S', { custom_field: customField }))).toBeUndefined();
  });
});

describe('classifyTransactions authorizations', () => {
  it.each(['T1300', 'T1301'])(
    'names an unknown session for a %s authorization older than the healing period',
    (code) => {
      const transaction = transactionOf(code);

      expect(classifyTransactions([transaction], NONE, NOW)).toEqual([
        { kind: 'authorization-without-session', customField: SESSION, transaction },
      ]);
    },
  );

  it('waits while the authorization is exactly as old as the healing period', () => {
    const transaction = transactionOf('T1300', 'S', {
      transaction_initiation_date: agoMs(HEAL_AFTER_MS).toISOString(),
    });

    expect(classifyTransactions([transaction], NONE, NOW)).toEqual([]);
  });

  it('ignores an authorization without initiation date', () => {
    expect(
      classifyTransactions([withoutField(transactionOf('T1300', 'S'), 'transaction_initiation_date')], NONE, NOW),
    ).toEqual([]);
  });

  it('ignores an authorization of a known session', () => {
    expect(classifyTransactions([transactionOf()], KNOWN, NOW)).toEqual([]);
  });

  it('ignores a transaction without event code', () => {
    expect(
      classifyTransactions([withoutField(transactionOf('T1300', 'S'), 'transaction_event_code')], NONE, NOW),
    ).toEqual([]);
  });
});

describe('classifyTransactions captures', () => {
  it.each(['S', 'P'])('names an unknown session for a capture with status %s as capture-without-session', (status) => {
    const transaction = captureTransactionOf(status);

    expect(classifyTransactions([transaction], NONE, NOW)).toEqual([
      { kind: 'capture-without-session', customField: SESSION, transaction },
    ]);
  });

  it('ignores a denied capture', () => {
    expect(classifyTransactions([captureTransactionOf('D')], NONE, NOW)).toEqual([]);
  });

  it('ignores a capture without status', () => {
    // PayPal always sends a status; the plugin must still not name such a row
    expect(classifyTransactions([withoutField(captureTransactionOf('S'), 'transaction_status')], NONE, NOW)).toEqual(
      [],
    );
  });

  it('leaves a capture of a known session to the check of its PayPal order', () => {
    expect(classifyTransactions([captureTransactionOf()], KNOWN, NOW)).toEqual([]);
  });

  it('names a capture of an unknown session regardless of its age', () => {
    expect(
      classifyTransactions([withoutField(captureTransactionOf('S'), 'transaction_initiation_date')], NONE, NOW),
    ).toHaveLength(1);
  });
});

describe('latestVersionsOf', () => {
  it('keeps only the newest state of each transaction', () => {
    const authorized = transactionOf('T1300', 'P', { transaction_updated_date: '2026-01-09T13:00:00Z' });
    const voided = transactionOf('T1302', 'V', { transaction_updated_date: '2026-01-09T14:00:00Z' });
    const other = transactionOf('T1300', 'S', { transaction_id: 'TX2' });

    expect([latestVersionsOf([voided, authorized, other]), latestVersionsOf([authorized, voided])]).toEqual([
      [voided, other],
      [voided],
    ]);
  });

  it('takes the later listed state when both carry the same time', () => {
    const sameTime = { transaction_updated_date: '2026-01-09T13:00:00Z' };
    const first = transactionOf('T1300', 'P', sameTime);
    const second = transactionOf('T1300', 'S', sameTime);

    expect(latestVersionsOf([first, second])).toEqual([second]);
  });
});

describe('isExplainedBy', () => {
  const capturedRows = { capture_rows: [{ id: 'capt_1', created_at: agoMs(HEAL_AFTER_MS * 2) }] };
  const captured = sessionStateOf({ order_capture_ids: ['capt_1'], payment: paymentStateOf(capturedRows) });
  const authorized = sessionStateOf({ payment: paymentStateOf({ captured_at: null }) });
  const canceled = sessionStateOf({ payment: paymentStateOf({ captured_at: null, canceled_at: agoMs(1) }) });
  const recorded = sessionStateOf({ payment: paymentStateOf({ refund_keys: ['paypal-refund:TX1:2'] }) });
  const withoutOrder = sessionStateOf({ order_id: null, payment: null });
  const canceledOrder = sessionStateOf({ order_canceled: true, payment: paymentStateOf(capturedRows) });
  const notOnOrder = sessionStateOf({ payment: paymentStateOf(capturedRows) });
  const paidWithoutOrder = sessionStateOf({
    order_id: null,
    order_capture_ids: ['capt_1'],
    payment: paymentStateOf(capturedRows),
  });
  const canceledOrderOnRecord = sessionStateOf({
    order_canceled: true,
    order_capture_ids: ['capt_1'],
    payment: paymentStateOf(capturedRows),
  });
  const refundOfOther = sessionStateOf({ payment: paymentStateOf({ refund_keys: ['paypal-refund:TX9:2'] }) });

  it.each<[string, [string, string], SessionState, boolean]>([
    ['a capture of a captured payment of an open order', ['T0006', 'S'], captured, true],
    ['a captured authorization of a captured payment', ['T1300', 'S'], captured, true],
    ['a capture of an authorized payment', ['T0006', 'S'], authorized, false],
    ['a capture of a canceled payment', ['T0006', 'S'], canceled, false],
    ['a capture without an order', ['T0006', 'S'], withoutOrder, false],
    ['a capture of a canceled order', ['T0006', 'S'], canceledOrder, false],
    ['a capture not on the order', ['T0006', 'S'], notOnOrder, false],
    ['a capture of a payment without an order', ['T0006', 'S'], paidWithoutOrder, false],
    ['a capture of a canceled order that lists its capture', ['T0006', 'S'], canceledOrderOnRecord, false],
    ['a pending capture', ['T0006', 'P'], captured, false],
    ['a reversed capture', ['T0006', 'V'], captured, false],
    ['an open authorization of an authorized payment', ['T1300', 'P'], authorized, true],
    ['an open T1301 authorization of an authorized payment', ['T1301', 'P'], authorized, true],
    ['a capture pending in PayPal of an authorized payment', ['T0006', 'P'], authorized, false],
    ['an authorization in another status of an authorized payment', ['T1300', 'D'], authorized, false],
    ['an open authorization of a captured payment', ['T1300', 'P'], captured, false],
    ['an open authorization without an order', ['T1300', 'P'], withoutOrder, false],
    ['an open authorization of a canceled payment', ['T1300', 'P'], canceled, false],
    ['a void of a canceled payment', ['T1302', 'V'], canceled, true],
    ['a void event of a canceled payment', ['T9900', 'S'], canceled, true],
    ['a void without a payment', ['T1302', 'V'], withoutOrder, true],
    ['a void of an authorized payment', ['T1302', 'V'], authorized, false],
    ['a void event of a captured payment', ['T9900', 'S'], captured, false],
    ['a refund recorded in Medusa', ['T1107', 'S'], recorded, true],
    [
      'a refund Medusa made',
      ['T1107', 'S'],
      sessionStateOf({ payment: paymentStateOf({ refund_ids: ['TX1'] }) }),
      true,
    ],
    ['a refund recorded for another transaction', ['T1107', 'S'], refundOfOther, false],
    ['a reversal booked like a refund', ['T1106', 'S'], recorded, false],
    ['a refund not recorded in Medusa', ['T1107', 'S'], captured, false],
    ['a refund without a payment', ['T1107', 'S'], withoutOrder, false],
    ['a pending refund', ['T1107', 'P'], recorded, false],
    ['a currency conversion', ['T0200', 'S'], withoutOrder, true],
    ['a reversal', ['T1106', 'S'], captured, false],
  ])('%s', (_name, [code, status], session, explained) => {
    expect(isExplainedBy(transactionOf(code, status), session)).toBe(explained);
  });

  // each base row is explained for its session while it has its event code
  it.each([
    ['a transaction without event code', 'T1300', captured],
    ['a transaction without event code booked like a refund', 'T1107', recorded],
  ])('does not explain %s', (_name, code, session) => {
    expect(isExplainedBy(withoutField(transactionOf(code, 'S'), 'transaction_event_code'), session)).toBe(false);
  });
});
