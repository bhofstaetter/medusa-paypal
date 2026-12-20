import type { ILockingModule } from '@medusajs/framework/types';

type Logger = { warn: (message: string) => void };

// For a key that only the plugin takes and only inside one call: execute is enough, and on Postgres it is an advisory lock
// that ends with the connection, where an acquire row of a crashed process would block the key for good (docs: the row of
// a dead owner is refused to everybody, advisory-lock.js:49-78). The locking providers word "not acquired" differently, so
// no text is read: an execute that fails before the job started never held the lock; an error of the job passes on.
// Measured on Postgres 2.24.1: a refused execute answers after its timeout plus about 5 s, and the waiters pin a connection
// until then (execute rolls back on the connection that waits for pg_advisory_xact_lock)
export async function executeOnce<T>(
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
