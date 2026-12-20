import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeLocked } from '../lib/execute-locked';

afterEach(() => vi.useRealTimers());

type Call = { keys: string | string[]; ownerId: string | undefined };
const OUTAGE = new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'connect ECONNREFUSED 127.0.0.1:6379');

function lockingOf(refusals: unknown[] = []) {
  const acquired: Call[] = [];
  const released: Call[] = [];
  return {
    acquired,
    released,
    acquire: async (keys: string | string[], args?: { ownerId?: string }) => {
      acquired.push({ keys, ownerId: args?.ownerId });
      const refusal = refusals.shift();
      if (refusal) throw refusal;
    },
    release: async (keys: string | string[], args?: { ownerId?: string }) => {
      released.push({ keys, ownerId: args?.ownerId });
      return true;
    },
  };
}

const busy = () => new MedusaError(MedusaError.Types.CONFLICT, 'busy', 'x_busy');

describe('executeLocked', () => {
  it('runs the job between acquire and release of the same owner, with an explicit ttl', async () => {
    const locking = lockingOf();
    const acquire = vi.spyOn(locking, 'acquire');

    await expect(executeLocked(locking, 'k', async () => 'done', { timeout: 30 })).resolves.toBe('done');

    expect({
      acquired: locking.acquired.length,
      same: locking.acquired[0]?.ownerId === locking.released[0]?.ownerId,
    }).toEqual({
      acquired: 1,
      same: true,
    });
    expect(acquire.mock.calls[0]?.[1]).toMatchObject({ expire: 120 });
    expect(locking.released[0]?.ownerId).toEqual(expect.any(String));
  });

  it('uses another owner for every run', async () => {
    const locking = lockingOf();

    await executeLocked(locking, 'k', async () => 1, { timeout: 30 });
    await executeLocked(locking, 'k', async () => 1, { timeout: 30 });

    expect(locking.released[0]?.ownerId).not.toBe(locking.released[1]?.ownerId);
  });

  it('releases after an error of the job and passes the error on unchanged', async () => {
    const locking = lockingOf();
    const failed = new MedusaError(MedusaError.Types.NOT_ALLOWED, 'refused by PayPal');

    await expect(executeLocked(locking, 'k', () => Promise.reject(failed), { timeout: 30, busy })).rejects.toBe(failed);
    expect(locking.released).toHaveLength(1);
  });

  it('keeps the result of the job when the release fails, and says so', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = { ...lockingOf(), release: () => Promise.reject(OUTAGE) };

    await expect(executeLocked(locking, 'k', async () => 'done', { timeout: 30, logger: { warn } })).resolves.toBe(
      'done',
    );
    expect(warn.mock.calls[0]?.[0]).toContain('not released');
  });

  it('keeps the result of the job when the lock was lost before its release, and says so', async () => {
    const warn = vi.fn<(message: string) => void>();
    // every locking provider answers false when the lock expired or another owner holds it
    const locking = { ...lockingOf(), release: async () => false };

    await expect(executeLocked(locking, 'k', async () => 'done', { timeout: 30, logger: { warn } })).resolves.toBe(
      'done',
    );
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock of k was lost before the job ended, the job ran partly without it'],
    ]);
  });

  it('retries a refused acquire until the lock is free', async () => {
    vi.useFakeTimers();
    const locking = lockingOf([OUTAGE, OUTAGE]);

    const run = executeLocked(locking, 'k', async () => 'done', { timeout: 30 });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(run).resolves.toBe('done');
    expect(locking.acquired).toHaveLength(3);
  });

  it('answers busy at the timeout with the error of the provider as cause, whatever it says, and logs it once', async () => {
    vi.useFakeTimers();
    // @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:66 (acquire)
    const taken = new Error('"k" is already locked.');
    const warn = vi.fn<(message: string) => void>();
    const locking = { ...lockingOf(), acquire: () => Promise.reject(taken) };

    const run = executeLocked(locking, 'k', async () => 'done', { timeout: 2, busy, logger: { warn } });
    const refused = run.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3000);

    expect(await refused).toMatchObject({ code: 'x_busy', cause: taken });
    expect(warn.mock.calls).toEqual([['[paypal] lock of k not acquired: Error: "k" is already locked.']]);
  });

  it('shows an outage as the original error when the caller names no busy error', async () => {
    const locking = { ...lockingOf(), acquire: () => Promise.reject(OUTAGE) };

    await expect(executeLocked(locking, 'k', async () => 'done', { timeout: 0 })).rejects.toBe(OUTAGE);
  });

  it('releases the keys a failed acquire of several keys may hold', async () => {
    const locking = lockingOf([OUTAGE]);

    await executeLocked(locking, ['a', 'b'], async () => 1, { timeout: 0 }).catch(() => undefined);

    expect(locking.released).toEqual([{ keys: ['a', 'b'], ownerId: locking.acquired[0]?.ownerId }]);
  });
});
