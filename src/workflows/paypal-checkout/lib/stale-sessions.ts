import type {
  ILockingModule,
  PaymentCollectionDTO,
  PaymentSessionDTO,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { PaymentCollectionStatus, PaymentSessionStatus } from '@medusajs/framework/utils';

import { completionLockKeyOf } from './completion-lock';
import { executeLocked } from './execute-locked';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
type CollectionSession = Pick<PaymentSessionDTO, 'id' | 'provider_id' | 'status'>;
type OpenCollection = Pick<PaymentCollectionDTO, 'id' | 'status'> & { payment_sessions?: (CollectionSession | null)[] };

const OPEN_COLLECTION_STATUSES = new Set<string>([PaymentCollectionStatus.NOT_PAID, PaymentCollectionStatus.AWAITING]);
const SETTLED_SESSION_STATUSES = new Set<string>([PaymentSessionStatus.AUTHORIZED, PaymentSessionStatus.CAPTURED]);

const LOCK_TIMEOUT_SECONDS = 30;

async function openCollectionsOf(query: Query, orderId: string) {
  const { data } = await query.graph({
    entity: 'order',
    fields: [
      'id',
      'payment_collections.id',
      'payment_collections.status',
      'payment_collections.payment_sessions.id',
      'payment_collections.payment_sessions.provider_id',
      'payment_collections.payment_sessions.status',
    ],
    filters: { id: orderId },
  });
  return (data[0]?.payment_collections ?? []).filter(
    (collection: OpenCollection | null) => collection && OPEN_COLLECTION_STATUSES.has(collection.status),
  );
}

async function findUnauthorizedPayPalSessionIdsOf(query: Query, orderId: string): Promise<string[]> {
  return (await openCollectionsOf(query, orderId))
    .flatMap((collection: OpenCollection | null) => collection?.payment_sessions ?? [])
    .filter(
      (session: CollectionSession | null) =>
        session?.provider_id === PAYPAL_PROVIDER_ID && !SETTLED_SESSION_STATUSES.has(session.status),
    )
    .map((session: CollectionSession | null) => session?.id ?? '');
}

export async function deleteUnauthorizedPayPalSessionsOf(
  deps: {
    query: Query;
    locking: Pick<ILockingModule, 'acquire' | 'release'>;
    deleteSessions: (ids: string[]) => Promise<unknown>;
  },
  orderId: string,
): Promise<void> {
  const keys = await Promise.all(
    (await openCollectionsOf(deps.query, orderId)).map((collection: OpenCollection | null) =>
      completionLockKeyOf(deps.query, collection?.id ?? ''),
    ),
  );
  if (keys.length === 0) {
    return;
  }
  await executeLocked(
    deps.locking,
    keys,
    async () => {
      const ids = await findUnauthorizedPayPalSessionIdsOf(deps.query, orderId);
      if (ids.length > 0) {
        await deps.deleteSessions(ids);
      }
    },
    { timeout: LOCK_TIMEOUT_SECONDS },
  );
}
