import { describe, expect, it } from 'vitest';

import { holdsNoMoney } from '../lib/orders';
import { authorizationOf } from './unrecordable';

const NOW = new Date('2026-01-10T12:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
// A recorded authorization of this status; without expiration_time when none is given (deliberately partial)
const expiringAt = (status: string, msFromNow: number | undefined) => {
  const { expiration_time: _recorded, ...authorization } = authorizationOf(status);
  const payment = { ...authorization, id: 'AUTH1', status };
  return msFromNow === undefined
    ? payment
    : { ...payment, expiration_time: new Date(NOW.getTime() + msFromNow).toISOString() };
};

describe('holdsNoMoney', () => {
  it.each([
    ['a voided authorization', 'VOIDED', 24 * HOUR_MS, true],
    ['a denied authorization', 'DENIED', 24 * HOUR_MS, true],
    ['an open authorization before its expiration', 'CREATED', HOUR_MS, false],
    ['an open authorization expired 59 minutes ago', 'CREATED', -59 * 60 * 1000, false],
    ['an open authorization expired exactly 1 hour ago', 'CREATED', -HOUR_MS, true],
    ['an open authorization without expiration time', 'CREATED', undefined, false],
    ['a pending authorization expired 2 hours ago', 'PENDING', -2 * HOUR_MS, false],
    ['a captured authorization expired 2 hours ago', 'CAPTURED', -2 * HOUR_MS, false],
  ])('for %s', (_name, status, msFromNow, noMoney) => {
    expect(holdsNoMoney(expiringAt(status, msFromNow), NOW)).toBe(noMoney);
  });
});
