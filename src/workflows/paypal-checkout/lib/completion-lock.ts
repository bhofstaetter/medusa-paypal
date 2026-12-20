import type { ILockingModule, RemoteQueryFunction } from '@medusajs/framework/types';

import { executeLocked } from './execute-locked';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const LOCK_TIMEOUT_SECONDS = 30;

// Medusa locks no payment collection id (core-flows 2.24.1, 2.25.0), so all plugin sides share this key of their own
export const paymentCollectionLockKeyOf = (paymentCollectionId: string) =>
  `paypal:payment-collection:${paymentCollectionId}`;

// completeCartWorkflow and processPaymentWorkflow lock the bare cart id; a collection without cart takes the plugin key
async function completionLockKeyOf(query: Query, paymentCollectionId: string): Promise<string> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id'],
    filters: { id: paymentCollectionId },
  });
  return data[0]?.cart?.id ?? paymentCollectionLockKeyOf(paymentCollectionId);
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
