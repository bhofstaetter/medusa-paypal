import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CALL_LIMITS,
  CHECK_LIMITS,
  DELETE_LIMITS,
  MONEY_POST_LIMITS,
  WEBHOOK_LIMITS,
} from '../../../providers/paypal/call-budgets';
import { executeLocked } from '../lib/execute-locked';
import { recordedLocking } from './recorded-locking';

afterEach(() => vi.useRealTimers());

const OUTAGE = new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'connect ECONNREFUSED 127.0.0.1:6379');

async function loadedLocking() {
  const recorded = recordedLocking();
  await recorded.isHeld('loads the module before a test advances the clock');
  const { locking, realLocking } = recorded;
  const loseLock = async () => {
    vi.useFakeTimers({ now: Date.now() + 120_000 });
    await realLocking.acquire('k', { ownerId: 'next-holder' });
    return 'done';
  };
  return {
    ...recorded,
    loseLock,
    acquiredBy: () => locking.acquire.mock.calls.map(([, args]) => args?.ownerId),
    releasedBy: () => locking.release.mock.calls.map(([, args]) => args?.ownerId),
  };
}

const busy = () => new MedusaError(MedusaError.Types.CONFLICT, 'busy', 'x_busy');

describe('executeLocked', () => {
  it('runs the job between acquire and release of the same owner, with an explicit ttl', async () => {
    const { locking, acquiredKeys, acquiredBy, releasedBy, isHeld } = await loadedLocking();
    const heldDuringJob: boolean[] = [];
    const job = async () => {
      heldDuringJob.push(await isHeld('k'));
      return 'done';
    };

    await expect(executeLocked(locking, 'k', job, { timeout: 30 })).resolves.toBe('done');

    expect({ acquired: acquiredKeys(), heldDuringJob, heldAfter: await isHeld('k') }).toEqual({
      acquired: ['k'],
      heldDuringJob: [true],
      heldAfter: false,
    });
    expect(releasedBy()).toEqual(acquiredBy());
    expect(releasedBy()).toEqual([expect.any(String)]);
    expect(locking.acquire.mock.calls[0]?.[1]).toMatchObject({ expire: 120 });
  });

  it('lets the lock expire 120 s after it was taken', async () => {
    const { locking, isHeld } = await loadedLocking();
    vi.useFakeTimers();
    const heldAt: Record<string, boolean> = {};
    const job = async () => {
      await vi.advanceTimersByTimeAsync(119_999);
      heldAt['119.999 s'] = await isHeld('k');
      await vi.advanceTimersByTimeAsync(1);
      heldAt['120 s'] = await isHeld('k');
      return 'done';
    };

    await expect(executeLocked(locking, 'k', job, { timeout: 30 })).resolves.toBe('done');
    expect(heldAt).toEqual({ '119.999 s': true, '120 s': false });
  });

  it('uses another owner for every run', async () => {
    const { locking, releasedBy } = await loadedLocking();

    await executeLocked(locking, 'k', () => Promise.resolve(1), { timeout: 30 });
    await executeLocked(locking, 'k', () => Promise.resolve(1), { timeout: 30 });

    expect(releasedBy()[0]).not.toBe(releasedBy()[1]);
  });

  it('releases after an error of the job and passes the error on unchanged', async () => {
    const { locking, releasedKeys, isHeld } = await loadedLocking();
    const failed = new MedusaError(MedusaError.Types.NOT_ALLOWED, 'refused by PayPal');

    await expect(executeLocked(locking, 'k', () => Promise.reject(failed), { timeout: 30, busy })).rejects.toBe(failed);
    expect(releasedKeys()).toEqual(['k']);
    expect(await isHeld('k')).toBe(false);
  });

  it('keeps the result of the job when the release fails, and says so', async () => {
    const warn = vi.fn<(message: string) => void>();
    const { locking } = await loadedLocking();
    locking.release.mockRejectedValue(OUTAGE);

    await expect(
      executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30, logger: { warn } }),
    ).resolves.toBe('done');
    expect(warn.mock.calls[0]?.[0]).toContain('not released');
  });

  it('keeps the result of the job when the lock was lost before its release, and says so', async () => {
    const warn = vi.fn<(message: string) => void>();
    const { locking, loseLock, isHeld } = await loadedLocking();

    await expect(executeLocked(locking, 'k', loseLock, { timeout: 30, logger: { warn } })).resolves.toBe('done');
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock of k was lost before the job ended, the job ran partly without it'],
    ]);
    expect(await isHeld('k')).toBe(true);
  });

  it('retries a refused acquire until the lock is free', async () => {
    const { locking } = await loadedLocking();
    vi.useFakeTimers();
    locking.acquire.mockRejectedValueOnce(OUTAGE).mockRejectedValueOnce(OUTAGE);

    const run = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30 });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(run).resolves.toBe('done');
    expect(locking.acquire.mock.calls).toHaveLength(3);
  });

  it('answers busy at the timeout with the error of the provider as cause, whatever it says, and logs it once', async () => {
    const { locking } = await loadedLocking();
    vi.useFakeTimers();
    const postgresLockTakenError = new Error('"k" is already locked.');
    const warn = vi.fn<(message: string) => void>();
    locking.acquire.mockRejectedValue(postgresLockTakenError);

    const run = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 2, busy, logger: { warn } });
    const refused = run.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3000);

    expect(await refused).toMatchObject({ code: 'x_busy', cause: postgresLockTakenError });
    expect(warn.mock.calls).toEqual([['[paypal] lock of k not acquired: Error: "k" is already locked.']]);
  });

  it('gives up in the attempt that falls on the timeout (0, 300, 600, 900 ms), not one later', async () => {
    const { locking, realLocking } = await loadedLocking();
    await realLocking.acquire('k', { ownerId: 'other-holder' });
    vi.useFakeTimers();

    const refused = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0.9, busy }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5000);

    expect(await refused).toMatchObject({ code: 'x_busy' });
    expect(locking.acquire.mock.calls).toHaveLength(4);
  });

  it('shows an outage as the original error when the caller names no busy error', async () => {
    const { locking } = await loadedLocking();
    locking.acquire.mockRejectedValue(OUTAGE);

    await expect(executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0 })).rejects.toBe(OUTAGE);
  });

  it('releases the keys a failed acquire of several keys may hold', async () => {
    const { locking, realLocking, acquiredBy, isHeld } = await loadedLocking();
    await realLocking.acquire('b', { ownerId: 'other-holder' });

    await executeLocked(locking, ['a', 'b'], () => Promise.resolve(1), { timeout: 0 }).catch(() => undefined);

    expect(locking.release.mock.calls).toEqual([[['a', 'b'], { ownerId: acquiredBy()[0] }]]);
    expect({ a: await isHeld('a'), b: await isHeld('b') }).toEqual({ a: false, b: true });
  });

  it('warns when the release finds the lock gone (ttl over, job too slow)', async () => {
    const warn = vi.fn<(message: string) => void>();
    const { locking, loseLock } = await loadedLocking();

    await expect(executeLocked(locking, 'k', loseLock, { timeout: 0, logger: { warn } })).resolves.toBe('done');

    expect(warn.mock.calls).toEqual([
      ['[paypal] lock of k was lost before the job ended, the job ran partly without it'],
    ]);
  });

  it('takes several keys in sorted order and gives back the ones it holds before it waits for the others', async () => {
    const { locking, realLocking, acquiredKeys, isHeld } = await loadedLocking();
    await realLocking.acquire('b', { ownerId: 'other-holder' });
    vi.useFakeTimers();

    const run = executeLocked(locking, ['b', 'a'], () => Promise.resolve('done'), { timeout: 30 });
    await vi.advanceTimersByTimeAsync(100);
    const aHeldWhileWaiting = await isHeld('a');
    await realLocking.release('b', { ownerId: 'other-holder' });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(run).resolves.toBe('done');
    expect({ aHeldWhileWaiting, acquired: acquiredKeys() }).toEqual({
      aHeldWhileWaiting: false,
      acquired: [
        ['a', 'b'],
        ['a', 'b'],
      ],
    });
  });
});

describe('a release that fails', () => {
  it('leaves the result alone without a logger when the release fails', async () => {
    const { locking } = await loadedLocking();
    locking.release.mockRejectedValue(OUTAGE);

    await expect(executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0 })).resolves.toBe('done');
  });

  it('leaves the result alone without a logger when the release finds the lock gone', async () => {
    const { locking, loseLock } = await loadedLocking();

    await expect(executeLocked(locking, 'k', loseLock, { timeout: 0 })).resolves.toBe('done');
    await expect(locking.release.mock.results[0]?.value).resolves.toBe(false);
  });

  it('is tried once more, then named once (not also as a lost lock) with key and owner and the SQL that removes a Postgres row', async () => {
    const warn = vi.fn<(message: string) => void>();
    const { locking } = await loadedLocking();
    locking.release.mockRejectedValue(OUTAGE);

    await executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0, logger: { warn } });

    expect(locking.release.mock.calls.length).toBe(2);
    expect(warn.mock.calls.length).toBe(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /^\[paypal\] lock k of owner [0-9a-f-]{36} not released .*Postgres locking provider keeps the row until it is deleted: DELETE FROM locking WHERE owner_id = '[0-9a-f-]{36}'$/,
    );
  });
});

// The ttl is not renewed: the PayPal calls that one job makes one after the other must end well inside it. Every sum is
// made of the exported limits (call-budgets.ts), so a changed limit fails here; a new PayPal call in a job needs its entry.
const CALL = CALL_LIMITS;
const CHECK = CHECK_LIMITS;
const DELETE = DELETE_LIMITS;
const MONEY = MONEY_POST_LIMITS;
const WEBHOOK = WEBHOOK_LIMITS;

type Budget = Pick<typeof CALL_LIMITS, 'budgetMs'>;
const budgetOf = (steps: Record<string, Budget>): Budget => ({
  budgetMs: Object.values(steps).reduce((total, { budgetMs }) => total + budgetMs, 0),
});

describe('the ttl of the lock', () => {
  const LOCK_TTL_MS = 120 * 1000;
  const limits = { CALL, CHECK, DELETE, MONEY, WEBHOOK };

  it.each(Object.entries(limits))('%s has a finite budget', (_name, limit) => {
    expect(Number.isFinite((limit as { budgetMs?: number }).budgetMs)).toBe(true);
  });

  const cancelPaymentOfProvider = budgetOf({
    readOrder: CALL,
    voidWithNormalClient: CALL,
    readAuthorizationAfterFailedVoid: CALL,
  });
  const deletePaymentOfProvider = budgetOf({ readOrder: DELETE, voidAuthorization: DELETE, readAuthorization: DELETE });
  const jobs = {
    'completion of a payment link': budgetOf({
      authorizePaymentOrMarkAsPaid: budgetOf({ readOrder: CALL, authorizeOrCapture: MONEY, readOrderAfter422: CALL }),
      cancelPaymentOfProvider,
    }),
    'start of a PayPal session of a payment link': budgetOf({
      readSessionAtPayPal: CALL,
      deleteOldSessionAtPayPal: deletePaymentOfProvider,
      createOrder: CALL,
    }),
    'abandon of a payment link': budgetOf({ check: CHECK, cancelPaymentOfProvider }),
    'check of a held PayPal payment': budgetOf({ heldCheckAndCollectionDeletionGuardInParallel: CHECK }),
    'issue of a payment link': budgetOf({ deleteSessionOfAnotherProvider: deletePaymentOfProvider }),
    'void of a reconciliation': budgetOf({
      cancelPaymentOrVoidAloneOfAuthorizationWithoutOrder: cancelPaymentOfProvider,
    }),
  };

  it.each(Object.entries(jobs))('outlasts the worst case of the %s by a quarter', (_name, { budgetMs }) => {
    expect(budgetMs * 1.25).toBeLessThanOrEqual(LOCK_TTL_MS);
  });

  it('is not undercut by a client without limits in the code that runs under a lock', () => {
    const roots = [
      'src/workflows/payment-links',
      'src/workflows/paypal-checkout',
      'src/workflows/paypal-reconciliation/lib',
      'src/api',
    ];
    const files = roots.flatMap((root) =>
      statSync(root).isDirectory()
        ? readdirSync(root, { recursive: true, encoding: 'utf8' })
            .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
            .map((file) => join(root, file))
        : [root],
    );
    // reconcile.ts reads without limits only outside ttl locks (session execute lock: Redis renews, Postgres holds a connection)
    const unlimited = Object.fromEntries(
      files.flatMap((file) => {
        const count = readFileSync(file, 'utf8').match(/payPalClientOf\([^,()]*\)/g)?.length ?? 0;
        return count > 0 ? [[file, count]] : [];
      }),
    );
    expect(unlimited).toEqual({ 'src/workflows/paypal-reconciliation/lib/reconcile.ts': 2 });
  });
});
