import { AsyncLocalStorage } from 'node:async_hooks';

import type { ILockingModule } from '@medusajs/framework/types';

type Logger = { warn: (message: string) => void };

// On Postgres each running execute pins a connection of the pool (knex default: 10) for the whole job, and its job needs another one for its queries (docs/operations.md#reconciliation-load)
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

// Only for a key that only the plugin takes: on Postgres execute ends with its connection, but an acquire row of a crashed process would block the key for good, and the two never block each other (docs/setup.md#locking-providers)
export async function executeOnce<T>(
  locking: Pick<ILockingModule, 'execute'>,
  key: string,
  job: () => Promise<T>,
  // unlimited: the job of the hourly run, whose own key already allows one at a time; its sessions take the turns
  options: { timeout: number; logger?: Logger | undefined; unlimited?: boolean },
): Promise<{ result: T } | { busy: unknown }> {
  return options.unlimited ? lockOnce(locking, key, job, options) : inTurn(() => lockOnce(locking, key, job, options));
}

// On Postgres a refused execute returns its connection to the pool while it still waits for the lock; the holder's next query would get it and wait for its own lock forever (knex transaction.js:143)
const heldInProcess = new Map<string, Promise<unknown>>();

async function lockOnce<T>(
  locking: Pick<ILockingModule, 'execute'>,
  key: string,
  job: () => Promise<T>,
  options: { timeout: number; logger?: Logger | undefined },
): Promise<{ result: T } | { busy: unknown }> {
  const holder = heldInProcess.get(key);
  if (!holder) {
    const attempt = lockAtProvider(locking, key, job, options);
    const free = () => heldInProcess.delete(key);
    heldInProcess.set(key, attempt.then(free, free));
    return attempt;
  }
  const askedAt = Date.now();
  if (!(await endsInTime(holder, options.timeout * 1000))) {
    const busy = new Error('This process still holds the lock.');
    options.logger?.warn(`[paypal] lock ${key} not acquired: ${String(busy)}`);
    return { busy };
  }
  return lockOnce(locking, key, job, { ...options, timeout: options.timeout - (Date.now() - askedAt) / 1000 });
}

async function endsInTime(holder: Promise<unknown>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const inTime = await Promise.race([holder.then(() => true), timedOut]);
  clearTimeout(timer);
  return inTime;
}

async function lockAtProvider<T>(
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
