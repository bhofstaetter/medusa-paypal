import type { BigNumberInput, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';

import { paymentLinkConflict } from './conflict';
import { paymentLinkItemsOf } from './items';
import { paymentLinkStatusOf } from './status';
import type { PaymentLinkStatus } from './status';
import { PAYMENT_LINK_TOKEN_KEY, isPaymentLinkToken, paymentLinkUrl } from './token';

type Query = Pick<RemoteQueryFunction, 'graph'>;

type PaymentLinkSession = {
  id: string;
  provider_id: string;
  status: string;
  amount: BigNumberInput;
  currency_code: string;
  data?: Record<string, unknown> | null;
};

export type PaymentLinkCollection = {
  id: string;
  status: string;
  amount: BigNumberInput;
  currency_code: string;
  metadata?: Record<string, unknown> | null;
  payment_sessions?: (PaymentLinkSession | null)[] | null;
};

const COLLECTION_FIELDS = [
  'id',
  'status',
  'amount',
  'currency_code',
  'metadata',
  'payment_sessions.id',
  'payment_sessions.provider_id',
  'payment_sessions.status',
  'payment_sessions.amount',
  'payment_sessions.currency_code',
  'payment_sessions.data',
];

function notFound(): MedusaError {
  return new MedusaError(MedusaError.Types.NOT_FOUND, 'Payment link not found');
}

export async function findOpenCollectionOfOrderIfAny(
  query: Query,
  orderId: string,
): Promise<PaymentLinkCollection | undefined> {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['id', ...COLLECTION_FIELDS.map((field) => `payment_collections.${field}`)],
    filters: { id: orderId },
  });
  const collections: (PaymentLinkCollection | null)[] = data[0]?.payment_collections ?? [];
  return (
    collections.find(
      (collection) =>
        collection && paymentLinkStatusOf(collection.status) === 'open' && MathBN.gt(collection.amount, 0),
    ) ?? undefined
  );
}

export async function findOpenCollectionOfOrder(query: Query, orderId: string): Promise<PaymentLinkCollection> {
  const open = await findOpenCollectionOfOrderIfAny(query, orderId);
  if (!open) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Order ${orderId} has no open payment collection`);
  }
  return open;
}

export async function findCollectionByToken(
  query: Query,
  collectionId: string,
  token: unknown,
): Promise<{ collection: PaymentLinkCollection; orderId: string; status: PaymentLinkStatus }> {
  const { data } = await query.graph({
    entity: 'order_payment_collection',
    fields: ['order_id', ...COLLECTION_FIELDS.map((field) => `payment_collection.${field}`)],
    filters: { payment_collection_id: collectionId },
  });
  const link = data[0];
  const collection: PaymentLinkCollection | undefined = link?.payment_collection ?? undefined;
  const status = collection && paymentLinkStatusOf(collection.status);
  if (!link || !collection || !status || !isPaymentLinkToken(collection.metadata?.[PAYMENT_LINK_TOKEN_KEY], token)) {
    throw notFound();
  }
  return { collection, orderId: link.order_id, status };
}

export async function paymentLinkOfCollection(query: Query, collectionId: string, storefrontUrl: string | undefined) {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['metadata', 'amount'],
    filters: { id: collectionId },
  });
  const token: unknown = data[0]?.metadata?.[PAYMENT_LINK_TOKEN_KEY];
  if (typeof token !== 'string' || token === '') {
    throw notFound();
  }
  return {
    url: paymentLinkUrl(collectionId, token, storefrontUrl),
    amount: Number(MathBN.convert(data[0]?.amount ?? 0).toString()),
  };
}

export function notOpenForPaymentConflictOf(status: PaymentLinkStatus): MedusaError | undefined {
  if (status === 'partially_paid') {
    return paymentLinkConflict('This payment link is partially paid');
  }
  return status === 'open' ? undefined : paymentLinkConflict('This payment link is not open for payment');
}

export function assertOpenForPayment(status: PaymentLinkStatus): void {
  const conflict = notOpenForPaymentConflictOf(status);
  if (conflict) {
    throw conflict;
  }
}

export async function paymentLinkViewOf(query: Query, collectionId: string, token: unknown) {
  const { collection, orderId, status } = await findCollectionByToken(query, collectionId, token);
  const { data } = await query.graph({
    entity: 'order',
    // Medusa berechnet items.total nur, wenn ein Order-Total auf oberster Ebene abgefragt wird (shouldIncludeTotals)
    fields: ['display_id', 'currency_code', 'total', 'items.id', 'items.title', 'items.quantity', 'items.total'],
    filters: { id: orderId },
  });
  const order = data[0];
  return {
    order_display_id: order?.display_id,
    currency_code: collection.currency_code,
    amount: Number(MathBN.convert(collection.amount).toString()),
    status,
    items: paymentLinkItemsOf(order?.items ?? []),
  };
}
