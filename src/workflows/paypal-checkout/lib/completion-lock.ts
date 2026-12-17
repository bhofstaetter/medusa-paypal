import type { ILockingModule, RemoteQueryFunction } from '@medusajs/framework/types';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const LOCK_TIMEOUT_SECONDS = 30;

// @medusajs/core-flows 2.23.2: completeCartWorkflow sperrt die Warenkorb-Id, completePaymentLinkWorkflow die Collection-Id
async function completionLockKeyOf(query: Query, paymentCollectionId: string): Promise<string> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id'],
    filters: { id: paymentCollectionId },
  });
  return data[0]?.cart?.id ?? paymentCollectionId;
}

export async function withCompletionOfCollectionLocked(
  deps: { query: Query; locking: Pick<ILockingModule, 'execute'> },
  paymentCollectionId: string,
  change: () => Promise<void>,
): Promise<void> {
  const key = await completionLockKeyOf(deps.query, paymentCollectionId);
  await deps.locking.execute(key, change, { timeout: LOCK_TIMEOUT_SECONDS });
}
