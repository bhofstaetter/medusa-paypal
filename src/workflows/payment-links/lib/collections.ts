import type { OrderDTO, PaymentCollectionDTO, PaymentSessionDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError, PaymentSessionStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { paymentLinkConflict, paymentLinkRefusal } from './conflict';
import { OrderItemRow, paymentLinkItemsOf } from './items';
import { Metadata } from './query-schemas';
import { paymentLinkStatusOf } from './status';
import type { PaymentLinkStatus } from './status';
import { PAYMENT_LINK_TOKEN_KEY, isPaymentLinkToken, paymentLinkUrl } from './token';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const PaymentLinkSessionRow = z.object({
  id: z.string(),
  provider_id: z.string(),
  status: z.string(),
  amount: QueriedMoney,
  currency_code: z.string(),
  data: Metadata,
}) satisfies z.ZodType<
  QueriedRow<Pick<PaymentSessionDTO, 'id' | 'provider_id' | 'status' | 'amount' | 'currency_code'>> &
    Nullish<Pick<PaymentSessionDTO, 'data'>>
>;

type PaymentLinkSession = z.infer<typeof PaymentLinkSessionRow>;

const PaymentLinkCollectionRow = z.object({
  id: z.string(),
  status: z.string(),
  amount: QueriedMoney,
  currency_code: z.string(),
  metadata: Metadata,
  payment_sessions: z.array(PaymentLinkSessionRow.nullable()).nullish(),
}) satisfies z.ZodType<
  QueriedRow<Pick<PaymentCollectionDTO, 'id' | 'status' | 'amount' | 'currency_code'>> &
    Nullish<Pick<PaymentCollectionDTO, 'metadata'>>
>;

export type PaymentLinkCollection = z.infer<typeof PaymentLinkCollectionRow>;

const PaymentLinkCollectionRef = z.custom<PaymentLinkCollection>(
  (value) => PaymentLinkCollectionRow.safeParse(value).success,
);

const OpenCandidate = PaymentLinkCollectionRow.pick({ status: true, amount: true });

const OrderWithCollections = z
  .object({
    is_draft_order: z.boolean().nullish() satisfies z.ZodType<OrderDTO['is_draft_order'] | null>,
    payment_collections: z.array(z.unknown()).nullish(),
  })
  .optional();

const CollectionWithOrderRow = PaymentLinkCollectionRow.extend({
  order: z.object({ id: z.string(), is_draft_order: z.boolean().nullish() }).nullish() satisfies z.ZodType<
    (Pick<OrderDTO, 'id'> & Nullish<Pick<OrderDTO, 'is_draft_order'>>) | null | undefined
  >,
});

const CollectionWithOrder = z
  .custom<z.infer<typeof CollectionWithOrderRow>>((value) => CollectionWithOrderRow.safeParse(value).success)
  .optional();

const CollectionLink = z.object({ metadata: Metadata, amount: QueriedMoney.nullish() }).optional() satisfies z.ZodType<
  Nullish<QueriedRow<Pick<PaymentCollectionDTO, 'metadata' | 'amount'>>> | undefined
>;

const OrderView = z
  .object({
    display_id: z.number().nullish() satisfies z.ZodType<OrderDTO['display_id'] | null | undefined>,
    items: z.array(OrderItemRow).nullish(),
  })
  .optional();

const isOpen = (collection: unknown) => {
  const candidate = OpenCandidate.safeParse(collection);
  return (
    candidate.success && paymentLinkStatusOf(candidate.data.status) === 'open' && MathBN.gt(candidate.data.amount, 0)
  );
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
    fields: ['id', 'is_draft_order', ...COLLECTION_FIELDS.map((field) => `payment_collections.${field}`)],
    filters: { id: orderId },
  });
  // Deleting a draft order unlinks its collections without a lock or a look at PayPal (delete-draft-order.js)
  const order = OrderWithCollections.parse(data[0]);
  if (order?.is_draft_order) {
    return undefined;
  }
  const open = (order?.payment_collections ?? []).find(isOpen);
  return open === undefined ? undefined : PaymentLinkCollectionRef.parse(open);
}

export async function findOpenCollectionOfOrder(query: Query, orderId: string): Promise<PaymentLinkCollection> {
  const open = await findOpenCollectionOfOrderIfAny(query, orderId);
  if (!open) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Order ${orderId} has no open payment collection`);
  }
  return open;
}

// Medusa 2.23 PaymentSessionStatus: error and canceled are dead; pending and requires_more hold no money yet, while
// pending_authorization (bank transfer, voucher …), authorized and captured hold or may already hold it
const DEAD_SESSION_STATUSES = new Set<string>([PaymentSessionStatus.ERROR, PaymentSessionStatus.CANCELED]);
const SESSION_STATUSES_WITHOUT_MONEY = new Set<string>([
  PaymentSessionStatus.PENDING,
  PaymentSessionStatus.REQUIRES_MORE,
]);

// A link session replaces the other sessions only once the buyer opens the link; until then both could be paid
export function otherProviderSessionsToDeleteOf(collection: PaymentLinkCollection): PaymentLinkSession[] {
  const others = (collection.payment_sessions ?? []).filter(
    (session): session is PaymentLinkSession =>
      session !== null && session.provider_id !== PAYPAL_PROVIDER_ID && !DEAD_SESSION_STATUSES.has(session.status),
  );
  const holding = others.find((session) => !SESSION_STATUSES_WITHOUT_MONEY.has(session.status));
  if (holding) {
    throw paymentLinkRefusal(
      `The open payment already has a payment session of ${holding.provider_id} (status ${holding.status}) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.`,
    );
  }
  return others;
}

function nonDraftOrderIdOf(collection: z.infer<typeof CollectionWithOrder>) {
  return collection?.order?.is_draft_order ? undefined : collection?.order?.id;
}

export async function findCollectionByToken(
  query: Query,
  collectionId: string,
  token: unknown,
): Promise<{ collection: PaymentLinkCollection; orderId: string; status: PaymentLinkStatus }> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: [...COLLECTION_FIELDS, 'order.id', 'order.is_draft_order'],
    filters: { id: collectionId },
  });
  const collection = CollectionWithOrder.parse(data[0]);
  const orderId = nonDraftOrderIdOf(collection);
  const status = collection && paymentLinkStatusOf(collection.status);
  if (!orderId || !status || !isPaymentLinkToken(collection.metadata?.[PAYMENT_LINK_TOKEN_KEY], token)) {
    throw notFound();
  }
  return { collection, orderId, status };
}

export async function paymentLinkOfCollection(query: Query, collectionId: string, storefrontUrl: string | undefined) {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['metadata', 'amount'],
    filters: { id: collectionId },
  });
  const link = CollectionLink.parse(data[0]);
  const token = link?.metadata?.[PAYMENT_LINK_TOKEN_KEY];
  if (typeof token !== 'string' || token === '') {
    throw notFound();
  }
  return {
    url: paymentLinkUrl(collectionId, token, storefrontUrl),
    amount: Number(MathBN.convert(link?.amount ?? 0).toString()),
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
    // Medusa computes items.total only if an order total is queried at the top level (shouldIncludeTotals)
    fields: ['display_id', 'currency_code', 'total', 'items.id', 'items.title', 'items.quantity', 'items.total'],
    filters: { id: orderId },
  });
  const order = OrderView.parse(data[0]);
  return {
    order_display_id: order?.display_id,
    currency_code: collection.currency_code,
    amount: Number(MathBN.convert(collection.amount).toString()),
    status,
    items: paymentLinkItemsOf(order?.items ?? []),
  };
}
