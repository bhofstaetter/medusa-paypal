import type { RemoteQueryFunction } from '@medusajs/framework/types';

import { formatAmount } from '../../../providers/paypal/client';
import { isPaymentLinkCollection } from '../../payment-links';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import type { KnownSession, SessionState } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
export const LOOKBACK_MS = 30 * DAY_MS;
// Ohne Bestellung und Zahlung entsteht Geld nur als Einzug ohne Bestellung; PENDING (z. B. eCheck) dauert mehrere Tage
export const UNPAID_LOOKBACK_MS = 7 * DAY_MS;
const PAID_LOOKBACK_MS = 180 * DAY_MS;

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

async function findPayPalSessions(
  query: Pick<RemoteQueryFunction, 'graph'>,
  filters: { created_at?: { $gte: Date }; status?: 'authorized'; id?: string },
) {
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
      'payment.captures.id',
      'payment.captures.created_at',
      'payment.refunds.amount',
      'payment.refunds.idempotency_key',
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
    return {
      id: row.id,
      created_at: new Date(row.created_at),
      paypal_order_id: typeof orderId === 'string' && orderId !== '' ? orderId : null,
      order_id: row.payment_collection.order?.id ?? null,
      order_canceled:
        row.payment_collection.order?.status === 'canceled' || row.payment_collection.order?.canceled_at != null,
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

export async function findPayPalSessionsToReconcile(query: Pick<RemoteQueryFunction, 'graph'>, now: Date) {
  const recent = await findPayPalSessions(query, { created_at: since(now, LOOKBACK_MS) });
  // Nach dem Autorisieren steht jede Session mit Payment auf authorized (payment-module.js authorizePaymentSession_)
  const paid = await findPayPalSessions(query, { status: 'authorized', created_at: since(now, PAID_LOOKBACK_MS) });
  const sessions = new Map([...recent, ...paid].map((session) => [session.id, session]));
  return [...sessions.values()].filter(({ created_at, payment, order_id }) => {
    const age = now.getTime() - created_at.getTime();
    const lookback = payment === null && order_id === null ? UNPAID_LOOKBACK_MS : LOOKBACK_MS;
    // Ein später Einzug auf eine aufgegebene Zahlung muss noch gefunden werden
    const canceledRecently =
      payment?.canceled_at != null && now.getTime() - payment.canceled_at.getTime() <= LOOKBACK_MS;
    return age <= lookback || payment?.captured_at != null || canceledRecently;
  });
}

export async function findKnownSessions(query: Pick<RemoteQueryFunction, 'graph'>, ids: string[]) {
  const { data } = await query.graph({
    entity: 'payment_session',
    fields: ['id', 'created_at', 'payment_collection.order.id'],
    filters: { id: ids },
  });
  return new Map(
    data.map((row): [string, KnownSession] => [
      row.id,
      { created_at: new Date(row.created_at), order_id: row.payment_collection.order?.id ?? null },
    ]),
  );
}
