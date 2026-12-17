import { describe, expect, it } from 'vitest';

import { HEAL_AFTER_MS } from '../lib/classify';
import { UNPAID_LOOKBACK_MS } from '../lib/sessions';
import { classifyTransactions, sessionIdOf } from '../lib/transactions';
import type { KnownSession, TransactionInfo } from '../lib/types';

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
const known = (session: KnownSession) => new Map([[SESSION, session]]);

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

      expect(classifyTransactions([transaction], new Map(), NOW)).toEqual([
        { kind: 'authorization-without-session', customField: SESSION, transaction },
      ]);
    },
  );

  it('waits while the authorization is exactly as old as the healing period', () => {
    const transaction = transactionOf({ transaction_initiation_date: agoMs(HEAL_AFTER_MS).toISOString() });

    expect(classifyTransactions([transaction], new Map(), NOW)).toEqual([]);
  });

  it('ignores an authorization without initiation date', () => {
    expect(classifyTransactions([transactionOf({ transaction_initiation_date: undefined })], new Map(), NOW)).toEqual(
      [],
    );
  });

  it('ignores an authorization of a known session', () => {
    expect(classifyTransactions([transactionOf()], known({ created_at: agoMs(1), order_id: null }), NOW)).toEqual([]);
  });

  it('ignores a transaction without event code', () => {
    expect(classifyTransactions([transactionOf({ transaction_event_code: undefined })], new Map(), NOW)).toEqual([]);
  });
});

describe('classifyTransactions captures', () => {
  it.each([
    ['S', 'capture-without-order'],
    ['P', 'payment-pending-without-order'],
  ])('names an unknown session for a capture with status %s as %s', (status, kind) => {
    const transaction = captureTransactionOf({ transaction_status: status });

    expect(classifyTransactions([transaction], new Map(), NOW)).toEqual([{ kind, customField: SESSION, transaction }]);
  });

  it.each(['D', undefined])('ignores a capture with status %s', (status) => {
    expect(classifyTransactions([captureTransactionOf({ transaction_status: status })], new Map(), NOW)).toEqual([]);
  });

  it('ignores a capture of a session with an order however old the session is', () => {
    const session = { created_at: agoMs(UNPAID_LOOKBACK_MS + 1), order_id: 'order_1' };

    expect(classifyTransactions([captureTransactionOf()], known(session), NOW)).toEqual([]);
  });

  it('ignores a capture of a session without order the session reconciliation still covers', () => {
    const session = { created_at: agoMs(UNPAID_LOOKBACK_MS), order_id: null };

    expect(classifyTransactions([captureTransactionOf()], known(session), NOW)).toEqual([]);
  });

  it('names a capture of a session without order older than the session reconciliation looks back', () => {
    const session = { created_at: agoMs(UNPAID_LOOKBACK_MS + 1), order_id: null };

    expect(classifyTransactions([captureTransactionOf()], known(session), NOW)).toHaveLength(1);
  });

  it('names a capture of an unknown session regardless of its age', () => {
    expect(
      classifyTransactions([captureTransactionOf({ transaction_initiation_date: undefined })], new Map(), NOW),
    ).toHaveLength(1);
  });
});
