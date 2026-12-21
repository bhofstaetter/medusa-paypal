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

afterEach(() => vi.useRealTimers());

type Call = { keys: string | string[]; ownerId: string | undefined };
const OUTAGE = new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'connect ECONNREFUSED 127.0.0.1:6379');

function lockingOf(refusals: Error[] = []) {
  const acquired: Call[] = [];
  const released: Call[] = [];
  return {
    acquired,
    released,
    acquire: (keys: string | string[], args?: { ownerId?: string }) => {
      acquired.push({ keys, ownerId: args?.ownerId });
      const refusal = refusals.shift();
      return refusal ? Promise.reject(refusal) : Promise.resolve();
    },
    release: (keys: string | string[], args?: { ownerId?: string }) => {
      released.push({ keys, ownerId: args?.ownerId });
      return Promise.resolve(true);
    },
  };
}

function expiringLocking() {
  let expiresAt = 0;
  return {
    heldNow: () => Date.now() < expiresAt,
    acquire: (_keys: string | string[], args?: { expire?: number }) => {
      expiresAt = Date.now() + (args?.expire ?? Number.POSITIVE_INFINITY) * 1000;
      return Promise.resolve();
    },
    release: () => Promise.resolve(Date.now() < expiresAt),
  };
}

const busy = () => new MedusaError(MedusaError.Types.CONFLICT, 'busy', 'x_busy');

describe('executeLocked', () => {
  it('runs the job between acquire and release of the same owner', async () => {
    const locking = lockingOf();

    await expect(executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30 })).resolves.toBe('done');

    expect({
      acquired: locking.acquired.length,
      same: locking.acquired[0]?.ownerId === locking.released[0]?.ownerId,
    }).toEqual({
      acquired: 1,
      same: true,
    });
    expect(locking.released[0]?.ownerId).toEqual(expect.any(String));
  });

  it('lets the lock expire 120 s after it was taken', async () => {
    vi.useFakeTimers();
    const locking = expiringLocking();
    const heldAt: Record<string, boolean> = {};
    const job = async () => {
      await vi.advanceTimersByTimeAsync(119_999);
      heldAt['119.999 s'] = locking.heldNow();
      await vi.advanceTimersByTimeAsync(1);
      heldAt['120 s'] = locking.heldNow();
      return 'done';
    };

    await expect(executeLocked(locking, 'k', job, { timeout: 30 })).resolves.toBe('done');
    expect(heldAt).toEqual({ '119.999 s': true, '120 s': false });
  });

  it('uses another owner for every run', async () => {
    const locking = lockingOf();

    await executeLocked(locking, 'k', () => Promise.resolve(1), { timeout: 30 });
    await executeLocked(locking, 'k', () => Promise.resolve(1), { timeout: 30 });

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

    await expect(
      executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30, logger: { warn } }),
    ).resolves.toBe('done');
    expect(warn.mock.calls[0]?.[0]).toContain('not released');
  });

  it('keeps the result of the job when the lock was lost before its release, and says so', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = { ...lockingOf(), release: () => Promise.resolve(false) };

    await expect(
      executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30, logger: { warn } }),
    ).resolves.toBe('done');
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock of k was lost before the job ended, the job ran partly without it'],
    ]);
  });

  it('retries a refused acquire until the lock is free', async () => {
    vi.useFakeTimers();
    const locking = lockingOf([OUTAGE, OUTAGE]);

    const run = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 30 });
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

    const run = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 2, busy, logger: { warn } });
    const refused = run.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3000);

    expect(await refused).toMatchObject({ code: 'x_busy', cause: taken });
    expect(warn.mock.calls).toEqual([['[paypal] lock of k not acquired: Error: "k" is already locked.']]);
  });

  it('gives up in the attempt that falls on the timeout (0, 300, 600, 900 ms), not one later', async () => {
    vi.useFakeTimers();
    const locking = { ...lockingOf(), acquire: vi.fn<() => Promise<void>>(() => Promise.reject(new Error('taken'))) };

    const refused = executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0.9, busy }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await refused;

    expect(locking.acquire.mock.calls).toHaveLength(4);
  });

  it('shows an outage as the original error when the caller names no busy error', async () => {
    const locking = { ...lockingOf(), acquire: () => Promise.reject(OUTAGE) };

    await expect(executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0 })).rejects.toBe(OUTAGE);
  });

  it('releases the keys a failed acquire of several keys may hold', async () => {
    const locking = lockingOf([OUTAGE]);

    await executeLocked(locking, ['a', 'b'], () => Promise.resolve(1), { timeout: 0 }).catch(() => undefined);

    expect(locking.released).toEqual([{ keys: ['a', 'b'], ownerId: locking.acquired[0]?.ownerId }]);
  });

  it('warns when the release finds the lock gone (ttl over, job too slow)', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = { ...lockingOf(), release: () => Promise.resolve(false) };

    await expect(
      executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0, logger: { warn } }),
    ).resolves.toBe('done');

    expect(warn.mock.calls).toEqual([
      ['[paypal] lock of k was lost before the job ended, the job ran partly without it'],
    ]);
  });

  it('takes several keys in sorted order and gives back the ones it holds before it waits for the others', async () => {
    vi.useFakeTimers();
    const held = new Set<string>();
    const events: string[] = [];
    let bFree = false;
    const locking = {
      acquire: (keys: string | string[]) => {
        for (const key of [keys].flat()) {
          if (key === 'b' && !bFree) return Promise.reject(new MedusaError(MedusaError.Types.CONFLICT, 'taken'));
          held.add(key);
          events.push(`take ${key}`);
        }
        return Promise.resolve();
      },
      release: (keys: string | string[]) => {
        for (const key of [keys].flat()) held.delete(key);
        events.push(`give ${[keys].flat().join()}`);
        return Promise.resolve(true);
      },
    };

    const run = executeLocked(locking, ['b', 'a'], () => Promise.resolve('done'), { timeout: 30 });
    await vi.advanceTimersByTimeAsync(100);
    const heldWhileWaiting = [...held];
    bFree = true;
    await vi.advanceTimersByTimeAsync(1000);

    await expect(run).resolves.toBe('done');
    expect({ heldWhileWaiting, first: events[0] }).toEqual({ heldWhileWaiting: [], first: 'take a' });
  });
});
describe('a release that fails', () => {
  it.each([
    ['fails', () => Promise.reject(OUTAGE)],
    ['finds the lock gone', () => Promise.resolve(false)],
  ])('leaves the result alone without a logger when the release %s', async (_name, release) => {
    const locking = { ...lockingOf(), release };

    await expect(executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0 })).resolves.toBe('done');
  });

  it('is tried once more, then named once (not also as a lost lock) with key and owner and the SQL that removes a Postgres row', async () => {
    const warn = vi.fn<(message: string) => void>();
    const release = vi.fn<() => Promise<boolean>>(() => Promise.reject(OUTAGE));
    const locking = { ...lockingOf(), release };

    await executeLocked(locking, 'k', () => Promise.resolve('done'), { timeout: 0, logger: { warn } });

    expect(release.mock.calls.length).toBe(2);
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
