import type { ILockingModule, RemoteQueryFunction } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import { executeLocked } from './execute-locked';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const LOCK_TIMEOUT_SECONDS = 30;

const CollectionCartRow = z.object({ cart: z.object({ id: z.string().nullish() }).nullish() }).optional();

// The one key every plugin side locks a collection with: completeCartWorkflow and processPaymentWorkflow lock the bare
// cart id; Medusa locks no payment collection id (core-flows 2.24.1, 2.25.0), so one without cart takes a plugin key
export async function completionLockKeyOf(query: Query, paymentCollectionId: string): Promise<string> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id'],
    filters: { id: paymentCollectionId },
  });
  return CollectionCartRow.parse(data[0])?.cart?.id ?? `paypal:payment-collection:${paymentCollectionId}`;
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
