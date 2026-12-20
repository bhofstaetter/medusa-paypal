import { randomUUID } from 'node:crypto';

import type { ILockingModule } from '@medusajs/framework/types';

type Locking = Pick<ILockingModule, 'acquire' | 'release'>;
type Logger = { warn: (message: string) => void };
type Options = { timeout: number; busy?: (() => Error) | undefined; logger?: Logger | undefined };

// Long enough for the longest job: a PayPal money call ends within 36 s (call-budgets.ts); the completion lock of Medusa is 120 s too
export const LOCK_TTL_SECONDS = 120;
const RETRY_INTERVAL_MS = 300;

// Everything the plugin locks goes through acquire/release with an owner: the Postgres locking provider's execute (advisory
// lock) and acquire (row) never block each other, so execute would not exclude Medusa's acquireLockStep on the same key.
// Without a text of Medusa to read: a lock that is still taken at the timeout is "busy", the error of the provider is its cause
export async function acquireLocked(locking: Locking, keys: string | string[], ownerId: string, options: Options) {
  const giveUpAt = Date.now() + options.timeout * 1000;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
      await locking.acquire(keys, { ownerId, expire: LOCK_TTL_SECONDS });
      return;
    } catch (error) {
      if (Date.now() >= giveUpAt) {
        options.logger?.warn(`[paypal] lock of ${String(keys)} not acquired: ${String(error)}`);
        // a failed acquire of several keys may hold the first ones
        // oxlint-disable-next-line no-await-in-loop -- ends the loop
        await locking.release(keys, { ownerId }).catch(() => undefined);
        throw options.busy ? Object.assign(options.busy(), { cause: error }) : error;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
    await new Promise((resume) => setTimeout(resume, RETRY_INTERVAL_MS));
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
    // the job is done (a refund may have happened): a failing release must not hide that, the ttl ends the lock
    const released = await locking.release(keys, { ownerId }).catch((error: unknown) => {
      options.logger?.warn(`[paypal] lock of ${String(keys)} not released, it ends with its ttl: ${String(error)}`);
    });
    // every locking provider answers false for a lock that expired or that another owner holds
    if (released === false) {
      options.logger?.warn(
        `[paypal] lock of ${String(keys)} was lost before the job ended, the job ran partly without it`,
      );
    }
  }
}
