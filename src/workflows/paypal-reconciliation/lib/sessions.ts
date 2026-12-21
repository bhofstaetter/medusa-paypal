import type {
  CaptureDTO,
  OrderDTO,
  OrderDetailDTO,
  OrderTransactionDTO,
  PaymentCollectionDTO,
  PaymentDTO,
  PaymentSessionDTO,
  RefundDTO,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { RefundStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { formatAmount, refundIdsOf } from '../../../providers/paypal/client';
import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow, Related } from '../../../shared/queried-money';
import { isPaymentLinkCollection } from '../../payment-links';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import type { SessionState } from './types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LOOKBACK_MS = 30 * DAY_MS;
// Without an order and payment, money arises only as a capture without an order; PENDING (e.g. eCheck) takes several days
const UNPAID_LOOKBACK_MS = 7 * DAY_MS;
const PAID_LOOKBACK_MS = 180 * DAY_MS;
// Transaction Search lists a transaction up to 3 hours late; until then plus the 1-hour wait, the session is read every run
const RECENT_MS = 6 * HOUR_MS;
const CANCELED_ORDER_MS = DAY_MS;
// The safety sweep reads each session of the old windows once a week: those created in the current hour of the week
const SWEEP_HOURS = 7 * 24;

const asDate = (value: unknown) => (typeof value === 'string' || value instanceof Date ? new Date(value) : null);

const Moment = z.union([z.string(), z.number(), z.date()]);
const Data = z.record(z.string(), z.unknown());

const CaptureRow = z.object({ id: z.string(), created_at: z.unknown().optional() }) satisfies z.ZodType<
  Pick<CaptureDTO, 'id'> & Partial<Related<Pick<CaptureDTO, 'created_at'>, unknown>>
>;
const RefundRow = z.object({
  amount: QueriedMoney.nullish(),
  idempotency_key: z.unknown().optional(),
  status: z.unknown().optional(),
  updated_at: z.unknown().optional(),
}) satisfies z.ZodType<
  Nullish<QueriedRow<Pick<RefundDTO, 'amount'>>> &
    Related<Pick<RefundDTO, 'idempotency_key'>, unknown> &
    Partial<Related<Pick<RefundDTO, 'status'>, unknown>> & { updated_at?: unknown }
>;
const PaymentRow = z.object({
  id: z.string(),
  created_at: Moment,
  currency_code: z.string(),
  captured_at: z.unknown().optional(),
  canceled_at: z.unknown().optional(),
  data: Data.nullish(),
  captures: z.array(CaptureRow).nullish(),
  refunds: z.array(RefundRow).nullish(),
}) satisfies z.ZodType<
  Pick<PaymentDTO, 'id' | 'currency_code'> &
    Related<Pick<PaymentDTO, 'created_at'>, z.infer<typeof Moment>> &
    Related<Pick<PaymentDTO, 'captured_at' | 'canceled_at'>, unknown> &
    Nullish<Pick<PaymentDTO, 'data'>> &
    Nullish<Related<Pick<PaymentDTO, 'captures'>, z.infer<typeof CaptureRow>>> &
    Nullish<Related<Pick<PaymentDTO, 'refunds'>, z.infer<typeof RefundRow>>>
>;
const OrderTransactionRow = z.object({
  reference: z.unknown().optional(),
  reference_id: z.unknown().optional(),
}) satisfies z.ZodType<Partial<Related<Pick<OrderTransactionDTO, 'reference' | 'reference_id'>, unknown>>>;
const OrderRow = z.object({
  id: z.string().nullish(),
  status: z.string().nullish(),
  canceled_at: z.unknown().optional(),
  transactions: z.array(OrderTransactionRow).nullish(),
}) satisfies z.ZodType<
  Nullish<QueriedRow<Pick<OrderDTO, 'id' | 'status'>>> &
    Related<Pick<OrderDTO, 'canceled_at'>, unknown> &
    Nullish<Related<Pick<OrderDTO, 'transactions'>, z.infer<typeof OrderTransactionRow>>>
>;
const CollectionRow = z.object({
  id: z.string(),
  metadata: Data.nullish(),
  order: OrderRow.nullish(),
}) satisfies z.ZodType<
  Pick<PaymentCollectionDTO, 'id'> &
    Nullish<Pick<PaymentCollectionDTO, 'metadata'>> & { order?: z.infer<typeof OrderRow> | null | undefined }
>;
const SessionRow = z.object({
  id: z.string(),
  created_at: Moment,
  data: Data,
  payment: PaymentRow.nullish(),
  payment_collection: CollectionRow,
}) satisfies z.ZodType<
  Pick<PaymentSessionDTO, 'id' | 'data'> &
    Related<Pick<PaymentSessionDTO, 'created_at'>, z.infer<typeof Moment>> &
    Nullish<Related<Pick<PaymentSessionDTO, 'payment'>, z.infer<typeof PaymentRow>>> &
    Related<Required<Pick<PaymentSessionDTO, 'payment_collection'>>, z.infer<typeof CollectionRow>>
>;

type Payment = z.infer<typeof PaymentRow>;
type Order = z.infer<typeof OrderRow>;

function refundedAmountOf(refunds: Payment['refunds'], currencyCode: string): number {
  return (refunds ?? []).reduce((total, refund) => total + Number(formatAmount(refund.amount ?? 0, currencyCode)), 0);
}

function latestPendingRefundAtOf(refunds: Payment['refunds']): Date | null {
  const pending = (refunds ?? []).flatMap(({ status, updated_at }) =>
    status === RefundStatus.PENDING ? [asDate(updated_at)] : [],
  );
  return pending.reduce((latest, since) => (since && (!latest || since > latest) ? since : latest), null);
}

function captureRowsOf(captures: Payment['captures']) {
  return (captures ?? []).map((capture) => ({ id: capture.id, created_at: asDate(capture.created_at) }));
}

function captureTransactionIdsOf(transactions: Order['transactions']): string[] {
  return (transactions ?? []).flatMap((transaction) =>
    transaction.reference === 'capture' && typeof transaction.reference_id === 'string'
      ? [transaction.reference_id]
      : [],
  );
}

function refundKeysOf(refunds: Payment['refunds']): string[] {
  return (refunds ?? []).flatMap((refund) =>
    typeof refund.idempotency_key === 'string' ? [refund.idempotency_key] : [],
  );
}

type Range = { $gte?: Date; $lt?: Date };
type PaymentFilters = {
  captured_at?: Range | null;
  canceled_at?: Range | null;
  data?: Record<string, { $in: unknown[] }>;
  refunds?: { created_at: Range };
};
type SessionFilters = {
  created_at?: Range;
  status?: 'authorized';
  id?: unknown;
  data?: Record<string, { $in: unknown[] }>;
  $or?: SessionFilters[];
  payment?: PaymentFilters;
};

const REFERENCE_FIELDS = ['paypal_order_id', 'authorization_id', 'capture_id'];

// The PayPal ids Transaction Search names as paypal_reference_id: order, authorization, capture
function paypalIdsOf(...sources: (Record<string, unknown> | undefined)[]): string[] {
  const ids = sources.flatMap((data) => REFERENCE_FIELDS.map((field) => data?.[field]));
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
}

type Row = z.infer<typeof SessionRow>;

function isOrderCanceled(order: Row['payment_collection']['order']) {
  return order?.status === 'canceled' || (order?.canceled_at ?? null) !== null;
}

function orderStateOf(order: Row['payment_collection']['order']) {
  return {
    order_id: order?.id ?? null,
    order_canceled: isOrderCanceled(order),
    order_status: order?.status ?? null,
    order_canceled_at: asDate(order?.canceled_at),
    order_capture_ids: captureTransactionIdsOf(order?.transactions),
  };
}

function sessionStateOf(row: Row): SessionState {
  const orderId = row.data['paypal_order_id'];
  const paymentData = row.payment?.data ?? undefined;
  return {
    id: row.id,
    created_at: new Date(row.created_at),
    paypal_order_id: typeof orderId === 'string' && orderId !== '' ? orderId : null,
    payment_collection_id: row.payment_collection.id,
    paypal_ids: paypalIdsOf(row.data, paymentData),
    ...orderStateOf(row.payment_collection.order),
    payment_link: isPaymentLinkCollection(row.payment_collection.metadata),
    payment: row.payment
      ? {
          id: row.payment.id,
          created_at: new Date(row.payment.created_at),
          currency_code: row.payment.currency_code,
          captured_at: asDate(row.payment.captured_at),
          canceled_at: asDate(row.payment.canceled_at),
          capture_rows: captureRowsOf(row.payment.captures),
          refunded_amount: refundedAmountOf(row.payment.refunds, row.payment.currency_code),
          latest_pending_refund_at: latestPendingRefundAtOf(row.payment.refunds),
          refund_keys: refundKeysOf(row.payment.refunds),
          refund_ids: refundIdsOf(paymentData),
        }
      : null,
  };
}

async function findPayPalSessions(query: Pick<RemoteQueryFunction, 'graph'>, filters: SessionFilters) {
  const { data } = await query.graph({
    entity: 'payment_session',
    fields: [
      'id',
      'created_at',
      'data',
      'payment.id',
      'payment.created_at',
      'payment.currency_code',
      'payment.captured_at',
      'payment.canceled_at',
      'payment.data',
      'payment.captures.id',
      'payment.captures.created_at',
      'payment.refunds.amount',
      'payment.refunds.idempotency_key',
      'payment.refunds.status',
      'payment.refunds.updated_at',
      'payment_collection.id',
      'payment_collection.metadata',
      'payment_collection.order.id',
      'payment_collection.order.status',
      'payment_collection.order.canceled_at',
      'payment_collection.order.transactions.reference',
      'payment_collection.order.transactions.reference_id',
    ],
    filters: { provider_id: PAYPAL_PROVIDER_ID, ...filters },
  });
  return SessionRow.array().parse(data).map(sessionStateOf);
}

export async function findPayPalSession(query: Pick<RemoteQueryFunction, 'graph'>, id: string) {
  const sessions = await findPayPalSessions(query, { id });
  return sessions.find((session) => session.id === id);
}

const since = (now: Date, ageMs: number) => ({ $gte: new Date(now.getTime() - ageMs) });

const CHUNK = 1000;

async function inChunks(ids: unknown[], find: (chunk: unknown[]) => Promise<SessionState[]>) {
  const sessions: SessionState[] = [];
  for (let start = 0; start < ids.length; start += CHUNK) {
    // oxlint-disable-next-line no-await-in-loop -- one query at a time spares the database
    sessions.push(...(await find(ids.slice(start, start + CHUNK))));
  }
  return sessions;
}

export function findPayPalSessionsByIds(query: Pick<RemoteQueryFunction, 'graph'>, ids: unknown[]) {
  return inChunks(ids, (chunk) => findPayPalSessions(query, { id: chunk }));
}

export function findPayPalSessionsByPayPalIds(query: Pick<RemoteQueryFunction, 'graph'>, ids: unknown[]) {
  return inChunks(ids, (chunk) =>
    findPayPalSessions(query, {
      $or: [
        { data: { paypal_order_id: { $in: chunk } } },
        ...REFERENCE_FIELDS.map((field) => ({ payment: { data: { [field]: { $in: chunk } } } })),
      ],
    }),
  );
}

function isInOldWindows({ created_at, payment, order_id }: SessionState, now: Date) {
  const age = now.getTime() - created_at.getTime();
  const lookback = payment === null && order_id === null ? UNPAID_LOOKBACK_MS : LOOKBACK_MS;
  return (
    age <= PAID_LOOKBACK_MS &&
    (age <= lookback || (payment?.captured_at ?? null) !== null || wasCanceledRecently(payment, now))
  );
}

function wasCanceledRecently(payment: SessionState['payment'], now: Date) {
  return (
    payment?.canceled_at !== null &&
    payment?.canceled_at !== undefined &&
    now.getTime() - payment.canceled_at.getTime() <= LOOKBACK_MS
  );
}

function sweepRangesOf(now: Date) {
  const hour = Math.floor(now.getTime() / HOUR_MS);
  const oldest = Math.floor((now.getTime() - PAID_LOOKBACK_MS) / HOUR_MS);
  const ranges: { created_at: Range }[] = [];
  for (let start = hour; start >= oldest; start -= SWEEP_HOURS) {
    ranges.push({ created_at: { $gte: new Date(start * HOUR_MS), $lt: new Date((start + 1) * HOUR_MS) } });
  }
  return ranges;
}

const SessionRef = z.object({ id: z.string() }) satisfies z.ZodType<Pick<PaymentSessionDTO, 'id'>>;
const CollectionSessionRefs = z.object({
  payment_sessions: z.array(SessionRef.nullable()).nullish(),
}) satisfies z.ZodType<
  Nullish<Related<Pick<PaymentCollectionDTO, 'payment_sessions'>, z.infer<typeof SessionRef> | null>>
>;
const CanceledOrderRow = z.object({
  payment_collections: z.array(CollectionSessionRefs.nullable()).nullish(),
}) satisfies z.ZodType<
  Nullish<Related<Pick<OrderDetailDTO, 'payment_collections'>, z.infer<typeof CollectionSessionRefs> | null>>
>;

async function findSessionsOfCanceledOrders(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['payment_collections.payment_sessions.id'],
    filters: { canceled_at: since(now, CANCELED_ORDER_MS) },
  });
  const orders = CanceledOrderRow.array().parse(data);
  const ids = orders.flatMap(({ payment_collections }) =>
    (payment_collections ?? []).flatMap((collection) =>
      (collection?.payment_sessions ?? []).flatMap((session) => (session ? [session.id] : [])),
    ),
  );
  return findPayPalSessionsByIds(query, ids);
}

async function findSessionsChangedInMedusa(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const changedWithoutRefunds = await findPayPalSessions(query, {
    $or: [
      { payment: { captured_at: since(now, RECENT_MS) } },
      { payment: { canceled_at: since(now, RECENT_MS) } },
      { payment: { refunds: { created_at: since(now, RECENT_MS) } } },
    ],
  });
  return findPayPalSessionsByIds(
    query,
    changedWithoutRefunds.map(({ id }) => id),
  );
}

export async function findPayPalSessionsToReconcile(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const recent = await findPayPalSessions(query, { created_at: since(now, RECENT_MS) });
  // After authorizing, every session with a payment is authorized (payment-module.js authorizePaymentSession_)
  const openAuthorizations = await findPayPalSessions(query, {
    status: 'authorized',
    created_at: since(now, LOOKBACK_MS),
    payment: { captured_at: null, canceled_at: null },
  });
  const changedInMedusa = await findSessionsChangedInMedusa(query, now);
  const canceledOrders = await findSessionsOfCanceledOrders(query, now);
  const sweep = (await findPayPalSessions(query, { $or: sweepRangesOf(now) })).filter((session) =>
    isInOldWindows(session, now),
  );
  const sessions = [...recent, ...openAuthorizations, ...changedInMedusa, ...canceledOrders, ...sweep];
  return [...new Map(sessions.map((session) => [session.id, session])).values()];
}
