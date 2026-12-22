import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type SqlManager = {
  execute: (sql: string, parameters: unknown[]) => Promise<unknown>;
  transactional: <T>(work: (transaction: SqlManager) => Promise<T>) => Promise<T>;
};
type PostgresProvider = { getManager: () => SqlManager; hashStringToInt: (key: string) => number };

const RETRY_INTERVAL_MS = 300;
const LockAnswer = z.tuple([z.object({ locked: z.boolean() })]);

const propertyOf = (owner: unknown, name: string): unknown =>
  typeof owner === 'object' && owner !== null ? Reflect.get(owner, name) : undefined;

function isPostgresProvider(provider: unknown): provider is PostgresProvider {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    Reflect.get(provider.constructor, 'identifier') === 'locking-postgres' &&
    typeof propertyOf(provider, 'getManager') === 'function' &&
    typeof propertyOf(provider, 'hashStringToInt') === 'function'
  );
}

export function postgresProviderOf(locking: Pick<ILockingModule, 'execute'>): PostgresProvider | undefined {
  const providers = propertyOf(locking, 'providerService_');
  const retrieve = propertyOf(providers, 'retrieveProviderRegistration');
  if (typeof retrieve !== 'function') {
    return undefined;
  }
  const provider: unknown = Reflect.apply(retrieve, providers, [propertyOf(locking, 'defaultProviderId')]);
  return isPostgresProvider(provider) ? provider : undefined;
}

// Takes the lock of the provider's execute, which on a timeout returns its connection to the pool still waiting for the lock: the next query on it hangs (docs/setup.md#locking-providers)
export async function executeWithoutWaitingConnection<T>(
  provider: PostgresProvider,
  key: string,
  job: () => Promise<T>,
  timeoutSeconds: number,
): Promise<T> {
  const askedAt = Date.now();
  const done = await provider.getManager().transactional(async (transaction) => {
    const answer = await transaction.execute('SELECT pg_try_advisory_xact_lock(?) AS locked', [
      provider.hashStringToInt(key),
    ]);
    return LockAnswer.parse(answer)[0].locked ? { result: await job() } : undefined;
  });
  if (done) {
    return done.result;
  }
  if (timeoutSeconds <= 0) {
    throw new MedusaError(MedusaError.Types.CONFLICT, 'Another process holds the lock.');
  }
  await new Promise((resume) => setTimeout(resume, RETRY_INTERVAL_MS));
  return executeWithoutWaitingConnection(provider, key, job, timeoutSeconds - (Date.now() - askedAt) / 1000);
}
