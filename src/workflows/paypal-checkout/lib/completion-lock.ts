import type { ILockingModule, RemoteQueryFunction } from '@medusajs/framework/types';

import { executeLocked } from './execute-locked';
import { cartIdOfPaymentCollection } from './payment-owners';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const LOCK_TIMEOUT_SECONDS = 30;

export async function completionLockKeyOf(query: Query, paymentCollectionId: string): Promise<string> {
  return (
    (await cartIdOfPaymentCollection(query, paymentCollectionId)) ?? `paypal:payment-collection:${paymentCollectionId}`
  );
}

export async function withCompletionOfCollectionLocked<T>(
  deps: {
    query: Query;
    locking: Pick<ILockingModule, 'acquire' | 'release'>;
    busy?: (() => Error) | undefined;
    logger?: { warn: (message: string) => void } | undefined;
  },
  paymentCollectionId: string,
  change: () => Promise<T>,
): Promise<T> {
  const key = await completionLockKeyOf(deps.query, paymentCollectionId);
  return executeLocked(deps.locking, key, change, {
    timeout: LOCK_TIMEOUT_SECONDS,
    busy: deps.busy,
    logger: deps.logger,
  });
}
