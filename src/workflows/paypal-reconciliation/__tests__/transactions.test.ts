import { describe, expect, it } from 'vitest';

import { paymentStateOf, sessionStateOf } from '../_testing';
import { HEAL_AFTER_MS } from '../lib/classify';
import { classifyTransactions, isExplainedBy, latestVersionsOf, sessionIdOf } from '../lib/transactions';
import type { SessionState, TransactionInfo } from '../lib/types';

const NOW = new Date('2026-01-10T12:00:00Z');
const agoMs = (ms: number) => new Date(NOW.getTime() - ms);
const SESSION = 'payses_01HZ1';

const transactionOf = (overrides: Partial<TransactionInfo> = {}): TransactionInfo => ({
  transaction_id: 'TX1',
  transaction_event_code: 'T1300',
  transaction_initiation_date: agoMs(HEAL_AFTER_MS + 1).toISOString(),
  transaction_status: 'S',
  custom_field: SESSION,
  ...overrides,
});
const captureTransactionOf = (overrides: Partial<TransactionInfo> = {}) =>
  transactionOf({ transaction_event_code: 'T0006', ...overrides });
const NONE = new Set<string>();
const KNOWN = new Set([SESSION]);

describe('sessionIdOf', () => {
  it.each([SESSION, 'payses_abc'])('accepts %s', (customField) => {
    expect(sessionIdOf(transactionOf({ custom_field: customField }))).toBe(customField);
  });

  it.each([undefined, '', 'payses_', 'xpayses_1', 'payses_1-x', 'payses_1 ', 'ORDER-7'])(
    'rejects %s',
    (customField) => {
      expect(sessionIdOf(transactionOf({ custom_field: customField }))).toBeUndefined();
    },
  );
});

describe('classifyTransactions authorizations', () => {
  it.each(['T1300', 'T1301'])(
    'names an unknown session for a %s authorization older than the healing period',
    (code) => {
      const transaction = transactionOf({ transaction_event_code: code });

      expect(classifyTransactions([transaction], NONE, NOW)).toEqual([
        { kind: 'authorization-without-session', customField: SESSION, transaction },
      ]);
    },
  );

  it('waits while the authorization is exactly as old as the healing period', () => {
    const transaction = transactionOf({ transaction_initiation_date: agoMs(HEAL_AFTER_MS).toISOString() });

    expect(classifyTransactions([transaction], NONE, NOW)).toEqual([]);
  });

  it('ignores an authorization without initiation date', () => {
    expect(classifyTransactions([transactionOf({ transaction_initiation_date: undefined })], NONE, NOW)).toEqual([]);
  });

  it('ignores an authorization of a known session', () => {
    expect(classifyTransactions([transactionOf()], KNOWN, NOW)).toEqual([]);
  });

  it('ignores a transaction without event code', () => {
    expect(classifyTransactions([transactionOf({ transaction_event_code: undefined })], NONE, NOW)).toEqual([]);
  });
});

describe('classifyTransactions captures', () => {
  it.each(['S', 'P'])('names an unknown session for a capture with status %s as capture-without-session', (status) => {
    const transaction = captureTransactionOf({ transaction_status: status });

    expect(classifyTransactions([transaction], NONE, NOW)).toEqual([
      { kind: 'capture-without-session', customField: SESSION, transaction },
    ]);
  });

  it.each(['D', undefined])('ignores a capture with status %s', (status) => {
    expect(classifyTransactions([captureTransactionOf({ transaction_status: status })], NONE, NOW)).toEqual([]);
  });

  it('leaves a capture of a known session to the check of its PayPal order', () => {
    expect(classifyTransactions([captureTransactionOf()], KNOWN, NOW)).toEqual([]);
  });

  it('names a capture of an unknown session regardless of its age', () => {
    expect(
      classifyTransactions([captureTransactionOf({ transaction_initiation_date: undefined })], NONE, NOW),
    ).toHaveLength(1);
  });
});

describe('latestVersionsOf', () => {
  it('keeps only the newest state of each transaction', () => {
    const authorized = transactionOf({ transaction_status: 'P', transaction_updated_date: '2026-01-09T13:00:00Z' });
    const voided = transactionOf({
      transaction_event_code: 'T1302',
      transaction_status: 'V',
      transaction_updated_date: '2026-01-09T14:00:00Z',
    });
    const other = transactionOf({ transaction_id: 'TX2' });

    expect([latestVersionsOf([voided, authorized, other]), latestVersionsOf([authorized, voided])]).toEqual([
      [voided, other],
      [voided],
    ]);
  });

  it('takes the later listed state when both carry the same time', () => {
    const first = transactionOf({ transaction_status: 'P' });
    const second = transactionOf({ transaction_status: 'S' });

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

  it.each<[string, Partial<TransactionInfo>, SessionState, boolean]>([
    ['a capture of a captured payment of an open order', { transaction_event_code: 'T0006' }, captured, true],
    ['a captured authorization of a captured payment', { transaction_event_code: 'T1300' }, captured, true],
    ['a capture of an authorized payment', { transaction_event_code: 'T0006' }, authorized, false],
    ['a capture of a canceled payment', { transaction_event_code: 'T0006' }, canceled, false],
    ['a capture without an order', { transaction_event_code: 'T0006' }, withoutOrder, false],
    ['a capture of a canceled order', { transaction_event_code: 'T0006' }, canceledOrder, false],
    ['a capture not on the order', { transaction_event_code: 'T0006' }, notOnOrder, false],
    ['a pending capture', { transaction_event_code: 'T0006', transaction_status: 'P' }, captured, false],
    ['a reversed capture', { transaction_event_code: 'T0006', transaction_status: 'V' }, captured, false],
    ['an open authorization of an authorized payment', { transaction_status: 'P' }, authorized, true],
    [
      'an open T1301 authorization of an authorized payment',
      { transaction_event_code: 'T1301', transaction_status: 'P' },
      authorized,
      true,
    ],
    ['an open authorization of a captured payment', { transaction_status: 'P' }, captured, false],
    ['an open authorization without an order', { transaction_status: 'P' }, withoutOrder, false],
    ['an open authorization of a canceled payment', { transaction_status: 'P' }, canceled, false],
    ['a void of a canceled payment', { transaction_event_code: 'T1302', transaction_status: 'V' }, canceled, true],
    ['a void event of a canceled payment', { transaction_event_code: 'T9900' }, canceled, true],
    ['a void without a payment', { transaction_event_code: 'T1302', transaction_status: 'V' }, withoutOrder, true],
    [
      'a void of an authorized payment',
      { transaction_event_code: 'T1302', transaction_status: 'V' },
      authorized,
      false,
    ],
    ['a void event of a captured payment', { transaction_event_code: 'T9900' }, captured, false],
    ['a refund recorded in Medusa', { transaction_event_code: 'T1107' }, recorded, true],
    [
      'a refund Medusa made',
      { transaction_event_code: 'T1107' },
      sessionStateOf({ payment: paymentStateOf({ refund_ids: ['TX1'] }) }),
      true,
    ],
    ['a refund not recorded in Medusa', { transaction_event_code: 'T1107' }, captured, false],
    ['a refund without a payment', { transaction_event_code: 'T1107' }, withoutOrder, false],
    ['a pending refund', { transaction_event_code: 'T1107', transaction_status: 'P' }, recorded, false],
    ['a currency conversion', { transaction_event_code: 'T0200' }, withoutOrder, true],
    ['a reversal', { transaction_event_code: 'T1106' }, captured, false],
    ['a transaction without event code', { transaction_event_code: undefined }, captured, false],
  ])('%s', (_name, overrides, session, explained) => {
    expect(isExplainedBy(transactionOf(overrides), session)).toBe(explained);
  });
});
