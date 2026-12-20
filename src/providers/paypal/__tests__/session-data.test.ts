import { describe, expect, it } from 'vitest';

import { hasAskedForMoney, mayHoldMoney } from '../lib/session-data';

describe('mayHoldMoney', () => {
  it.each(['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED'])(
    'is false for an unmarked session whose order is still %s',
    (status) => {
      expect(mayHoldMoney({ status })).toBe(false);
    },
  );

  it.each(['COMPLETED', 'VOIDED', 'PENDING_APPROVAL'])(
    'is true for an unmarked session whose order is %s',
    (status) => {
      expect(mayHoldMoney({ status })).toBe(true);
    },
  );

  it.each([null, undefined, {}])('is true for session data without a status (%j)', (data) => {
    expect(mayHoldMoney(data)).toBe(true);
  });

  it('is true for a marked session whatever its status, also when the mark is null', () => {
    expect([
      mayHoldMoney({ status: 'CREATED', payment_requested_at: '2026-01-01T00:00:00Z' }),
      mayHoldMoney({ status: 'CREATED', payment_requested_at: null }),
    ]).toEqual([true, true]);
  });
});

describe('hasAskedForMoney', () => {
  it.each([null, undefined, {}])('is false for %j', (data) => {
    expect(hasAskedForMoney(data)).toBe(false);
  });
});
