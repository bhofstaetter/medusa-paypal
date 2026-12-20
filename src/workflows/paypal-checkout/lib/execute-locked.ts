import { randomUUID } from 'node:crypto';

import type { ILockingModule } from '@medusajs/framework/types';

type Locking = Pick<ILockingModule, 'acquire' | 'release'>;
type Logger = { warn: (message: string) => void };
type Options = { timeout: number; busy?: (() => Error) | undefined; logger?: Logger | undefined };

// Long enough for the longest job: a PayPal money call ends within 36 s (call-budgets.ts); the completion lock of Medusa is 120 s too
export const LOCK_TTL_SECONDS = 120;
const RETRY_INTERVAL_MS = 300;

// For keys that Medusa takes with acquire too (cart id, collection id): the Postgres locking provider's execute (advisory
// lock) and acquire (row) never block each other, so only acquire excludes Medusa's acquireLockStep. Its row is not
// renewed and a Postgres row of a dead owner is refused to everybody for good (advisory-lock.js:49-78, no expiry check):
// keep the jobs short (call-budgets.ts, guard in execute-locked.test.ts)
// A lock that is still taken at the timeout is "busy" without reading a text of Medusa; the error of the provider is its cause
export async function acquireLocked(locking: Locking, keys: string | string[], ownerId: string, options: Options) {
  const giveUpAt = Date.now() + options.timeout * 1000;
  // the same order everywhere, so two callers of several keys cannot wait for each other
  const ordered = Array.isArray(keys) ? keys.toSorted() : keys;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
      await locking.acquire(ordered, { ownerId, expire: LOCK_TTL_SECONDS });
      return;
    } catch (error) {
      // a failed acquire of several keys may hold the first ones: another caller of one of them must not wait for this one
      // oxlint-disable-next-line no-await-in-loop -- gives back before it waits
      await locking.release(ordered, { ownerId }).catch(() => undefined);
      if (Date.now() >= giveUpAt) {
        options.logger?.warn(`[paypal] lock of ${String(keys)} not acquired: ${String(error)}`);
        throw options.busy ? Object.assign(options.busy(), { cause: error }) : error;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
    await new Promise((resume) => setTimeout(resume, RETRY_INTERVAL_MS));
  }
}

export async function releaseLocked(locking: Locking, keys: string | string[], ownerId: string, logger?: Logger) {
  // the job is done (a refund may have happened): a failing release must not hide that, the ttl ends the lock
  const released = await locking.release(keys, { ownerId }).catch((error: unknown) => {
    logger?.warn(`[paypal] lock of ${String(keys)} not released, it ends with its ttl: ${String(error)}`);
    return true;
  });
  // every locking provider answers false for a lock that expired or that another owner holds
  if (released === false) {
    logger?.warn(`[paypal] lock of ${String(keys)} was lost before the job ended, the job ran partly without it`);
  }
}

export async function executeLocked<T>(
  locking: Locking,
  keys: string | string[],
  job: () => Promise<T>,
  options: Options,
): Promise<T> {
  const ownerId = randomUUID();
  await acquireLocked(locking, keys, ownerId, options);
  try {
    return await job();
  } finally {
    await releaseLocked(locking, keys, ownerId, options.logger);
  }
}
