import { AsyncLocalStorage } from 'node:async_hooks';

import type { ILockingModule } from '@medusajs/framework/types';

type Logger = { warn: (message: string) => void };

// For a key that only the plugin takes and only inside one call: execute is enough, and on Postgres it is an advisory lock
// that ends with the connection, where an acquire row of a crashed process would block the key for good (docs: the row of
// a dead owner is refused to everybody, advisory-lock.js:49-78). The locking providers word "not acquired" differently, so
// no text is read: an execute that fails before the job started never held the lock; an error of the job passes on.
// Measured on Postgres 2.24.1 (scratchT/P2/postgres-stuck-lock.md, addendum): a refused execute answered 6.0 s (timeout 1)
// and 7.0 s (timeout 2) while the holder held for 9 s and for 25 s, so not when the holder ended. The extra 5 s are knex's
// rollback timeout (knex transaction.js:143): for every timeout (1 s, 30 s) the connection still waits on
// pg_advisory_xact_lock until the holder ends, back in the pool, so the next query on it waits too (scratchT/N12/
// rollback-why.txt, 2.24.1 and 2.25.0). This holds for the run key, the session keys and the refund key. Each running execute
// pins a connection of the pool for the whole job (knex default max 10): 10 pinned made a query wait until they ended
// With the Postgres provider every running execute pins a connection of the pool (and its job needs another one for its
// queries), whether the hourly run, a webhook or a refund started it. So the plugin runs at most this many chains of jobs at
// once in a process, whatever the mix; the others wait their turn before they ask for the lock (this wait is not the timeout)
const MAX_CHAINS = 2;
let freeTurns = MAX_CHAINS;
const waiting: (() => void)[] = [];
// A job that takes another lock inside itself (the refund in a session) is part of its chain: it must not wait for a turn,
// as all turns could be held by chains that wait for exactly that
// Limit: work that a job schedules and that runs after the job ended still counts as inside the chain (no such path exists).
// The turns are counted per copy of this module, so a second copy in the process would double the bound
const inChain = new AsyncLocalStorage<true>();

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (inChain.getStore()) {
    return work();
  }
  if (freeTurns > 0) {
    freeTurns--;
  } else {
    await new Promise<void>((turn) => waiting.push(turn));
  }
  try {
    return await inChain.run(true, work);
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      freeTurns++;
    }
  }
}

export async function executeOnce<T>(
  locking: Pick<ILockingModule, 'execute'>,
  key: string,
  job: () => Promise<T>,
  // unlimited: the job of the hourly run, whose own key already allows one at a time; its sessions take the turns
  options: { timeout: number; logger?: Logger | undefined; unlimited?: boolean },
): Promise<{ result: T } | { busy: unknown }> {
  return options.unlimited ? lockOnce(locking, key, job, options) : inTurn(() => lockOnce(locking, key, job, options));
}

async function lockOnce<T>(
  locking: Pick<ILockingModule, 'execute'>,
  key: string,
  job: () => Promise<T>,
  options: { timeout: number; logger?: Logger | undefined },
): Promise<{ result: T } | { busy: unknown }> {
  const attempt: { started: boolean; done?: { result: T } } = { started: false };
  try {
    const result = await locking.execute(
      key,
      () => {
        attempt.started = true;
        return job().then((value) => {
          attempt.done = { result: value };
          return value;
        });
      },
      { timeout: options.timeout },
    );
    return { result };
  } catch (error) {
    if (attempt.done) {
      // the job is done: a lock that was lost (Redis lease) or cannot be released must not turn it into an error
      options.logger?.warn(`[paypal] lock ${key} was lost or could not be released after the job: ${String(error)}`);
      return attempt.done;
    }
    if (attempt.started) {
      throw error;
    }
    options.logger?.warn(`[paypal] lock ${key} not acquired: ${String(error)}`);
    return { busy: error };
  }
}
