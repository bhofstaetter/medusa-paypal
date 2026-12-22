import { AsyncLocalStorage } from 'node:async_hooks';

import type { ILockingModule } from '@medusajs/framework/types';

import { executeWithoutWaitingConnection, postgresProviderOf } from './postgres-lock';

type LockOptions = { timeout: number; logger?: { warn: (message: string) => void } | undefined };

// On Postgres each running execute pins a connection of the pool (knex default: 10) for the whole job, and its job needs another one for its queries (docs/operations.md#reconciliation-load)
const MAX_CHAINS = 2;
let freeTurns = MAX_CHAINS;
const waiting: (() => void)[] = [];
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
  options: LockOptions & { unlimited?: boolean },
): Promise<{ result: T } | { busy: unknown }> {
  return options.unlimited ? lockOnce(locking, key, job, options) : inTurn(() => lockOnce(locking, key, job, options));
}

// Jobs of one process wait here for each other in their order and without asking the provider; between processes see postgres-lock.ts
const heldInProcess = new Map<string, Promise<unknown>>();

async function lockOnce<T>(
  locking: Pick<ILockingModule, 'execute'>,
  key: string,
  job: () => Promise<T>,
  options: LockOptions,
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
    const busy = new Error('Another job of this process holds the lock or waits for it.');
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
  options: LockOptions,
): Promise<{ result: T } | { busy: unknown }> {
  const attempt: { started: boolean; done?: { result: T } } = { started: false };
  const trackedJob = () => {
    attempt.started = true;
    return job().then((value) => {
      attempt.done = { result: value };
      return value;
    });
  };
  try {
    const postgres = postgresProviderOf(locking);
    const result = await (postgres
      ? executeWithoutWaitingConnection(
          postgres.getManager(),
          postgres.hashStringToInt(key),
          trackedJob,
          options.timeout,
        )
      : locking.execute(key, trackedJob, { timeout: options.timeout }));
    return { result };
  } catch (error) {
    if (attempt.done) {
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
