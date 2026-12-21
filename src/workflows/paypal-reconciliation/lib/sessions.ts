import type { RemoteQueryFunction } from '@medusajs/framework/types';

import { formatAmount, refundIdsOf } from '../../../providers/paypal/client';
import { isPaymentLinkCollection } from '../../payment-links';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import type { SessionState } from './types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const LOOKBACK_MS = 30 * DAY_MS;
// Without an order and payment, money arises only as a capture without an order; PENDING (e.g. eCheck) takes several days
export const UNPAID_LOOKBACK_MS = 7 * DAY_MS;
const PAID_LOOKBACK_MS = 180 * DAY_MS;
// Transaction Search lists a transaction up to 3 hours late; until then plus the 1-hour wait, the session is read every run
export const RECENT_MS = 6 * HOUR_MS;
export const CANCELED_ORDER_MS = DAY_MS;
// The safety sweep reads each session of the old windows once a week: those created in the current hour of the week
const SWEEP_HOURS = 7 * 24;

const asDate = (value: unknown) => (typeof value === 'string' || value instanceof Date ? new Date(value) : null);

function refundedAmountOf(refunds: unknown, currencyCode: string): number {
  return Array.isArray(refunds)
    ? refunds.reduce(
        (total: number, refund: { amount?: number | string | null }) =>
          total + Number(formatAmount(refund.amount ?? 0, currencyCode)),
        0,
      )
    : 0;
}

function captureRowsOf(captures: unknown) {
  return Array.isArray(captures)
    ? captures.map((capture: { id: string; created_at?: unknown }) => ({
        id: capture.id,
        created_at: asDate(capture.created_at),
      }))
    : [];
}

function captureTransactionIdsOf(transactions: unknown): string[] {
  return Array.isArray(transactions)
    ? transactions.flatMap((transaction: { reference?: unknown; reference_id?: unknown }) =>
        transaction.reference === 'capture' && typeof transaction.reference_id === 'string'
          ? [transaction.reference_id]
          : [],
      )
    : [];
}

function refundKeysOf(refunds: unknown): string[] {
  return Array.isArray(refunds)
    ? refunds.flatMap((refund: { idempotency_key?: unknown }) =>
        typeof refund.idempotency_key === 'string' ? [refund.idempotency_key] : [],
      )
    : [];
}

type Range = { $gte?: Date; $lt?: Date };
type PaymentFilters = {
  captured_at?: Range | null;
  canceled_at?: Range | null;
  data?: Record<string, { $in: string[] }>;
  refunds?: { created_at: Range };
};
type SessionFilters = {
  created_at?: Range;
  status?: 'authorized';
  id?: string | string[];
  data?: Record<string, { $in: string[] }>;
  $or?: SessionFilters[];
  payment?: PaymentFilters;
};

const REFERENCE_FIELDS = ['paypal_order_id', 'authorization_id', 'capture_id'];

// The PayPal ids Transaction Search names as paypal_reference_id: order, authorization, capture
function paypalIdsOf(...sources: (Record<string, unknown> | undefined)[]): string[] {
  const ids = sources.flatMap((data) => REFERENCE_FIELDS.map((field) => data?.[field]));
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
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
  return data.map((row): SessionState => {
    const orderId: unknown = row.data.paypal_order_id;
    const paymentData: Record<string, unknown> | undefined = row.payment?.data ?? undefined;
    return {
      id: row.id,
      created_at: new Date(row.created_at),
      paypal_order_id: typeof orderId === 'string' && orderId !== '' ? orderId : null,
      payment_collection_id: row.payment_collection.id,
      paypal_ids: paypalIdsOf(row.data, paymentData),
      order_id: row.payment_collection.order?.id ?? null,
      order_canceled:
        row.payment_collection.order?.status === 'canceled' ||
        (row.payment_collection.order?.canceled_at ?? null) !== null,
      order_status: row.payment_collection.order?.status ?? null,
      order_canceled_at: asDate(row.payment_collection.order?.canceled_at),
      order_capture_ids: captureTransactionIdsOf(row.payment_collection.order?.transactions),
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
            refund_keys: refundKeysOf(row.payment.refunds),
            refund_ids: refundIdsOf(paymentData),
          }
        : null,
    };
  });
}

export async function findPayPalSession(query: Pick<RemoteQueryFunction, 'graph'>, id: string) {
  const sessions = await findPayPalSessions(query, { id });
  return sessions.find((session) => session.id === id);
}

const since = (now: Date, ageMs: number) => ({ $gte: new Date(now.getTime() - ageMs) });

const CHUNK = 1000;

async function inChunks(ids: string[], find: (chunk: string[]) => Promise<SessionState[]>) {
  const sessions: SessionState[] = [];
  for (let start = 0; start < ids.length; start += CHUNK) {
    // oxlint-disable-next-line no-await-in-loop -- one query at a time spares the database
    sessions.push(...(await find(ids.slice(start, start + CHUNK))));
  }
  return sessions;
}

export function findPayPalSessionsByIds(query: Pick<RemoteQueryFunction, 'graph'>, ids: string[]) {
  return inChunks(ids, (chunk) => findPayPalSessions(query, { id: chunk }));
}

// Sessions whose PayPal order, authorization or capture has one of these ids
export function findPayPalSessionsByPayPalIds(query: Pick<RemoteQueryFunction, 'graph'>, ids: string[]) {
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
  // A late capture on an abandoned payment must still be found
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

async function findSessionsOfCanceledOrders(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['payment_collections.payment_sessions.id'],
    filters: { canceled_at: since(now, CANCELED_ORDER_MS) },
  });
  const orders: { payment_collections?: ({ payment_sessions?: ({ id: string } | null)[] } | null)[] | null }[] = data;
  const ids = orders.flatMap(({ payment_collections }) =>
    (payment_collections ?? []).flatMap((collection) =>
      (collection?.payment_sessions ?? []).flatMap((session) => (session ? [session.id] : [])),
    ),
  );
  return findPayPalSessionsByIds(query, ids);
}

// Everything else reaches reconciliation as a change at PayPal: by webhook or through Transaction Search
export async function findPayPalSessionsToReconcile(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const recent = await findPayPalSessions(query, { created_at: since(now, RECENT_MS) });
  // After authorizing, every session with a payment is authorized (payment-module.js authorizePaymentSession_)
  const openAuthorizations = await findPayPalSessions(query, {
    status: 'authorized',
    created_at: since(now, LOOKBACK_MS),
    payment: { captured_at: null, canceled_at: null },
  });
  // A capture, void or refund in Medusa can show a finding only after the 1-hour wait, or none at PayPal at all
  const changedInMedusa = await findPayPalSessions(query, {
    $or: [
      { payment: { captured_at: since(now, RECENT_MS) } },
      { payment: { canceled_at: since(now, RECENT_MS) } },
      { payment: { refunds: { created_at: since(now, RECENT_MS) } } },
    ],
  });
  const canceledOrders = await findSessionsOfCanceledOrders(query, now);
  const sweep = (await findPayPalSessions(query, { $or: sweepRangesOf(now) })).filter((session) =>
    isInOldWindows(session, now),
  );
  const sessions = [...recent, ...openAuthorizations, ...changedInMedusa, ...canceledOrders, ...sweep];
  return [...new Map(sessions.map((session) => [session.id, session])).values()];
}
