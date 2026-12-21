import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { Exchange } from './recorder/sanitize';

// Answers recorded from the PayPal sandbox (pnpm fixtures:record, see docs/contributing.md). Tests take PayPal's
// payloads from here; states the sandbox cannot produce live in unrecordable.ts.
const DIR = join(__dirname, 'recordings');

const recordingSchema = z.looseObject({
  exchanges: z.array(
    z.looseObject({
      name: z.string(),
      request: z.looseObject({
        method: z.string(),
        path: z.string(),
        headers: z.record(z.string(), z.string()),
        body: z.unknown().optional(),
      }),
      response: z.looseObject({
        status: z.number(),
        headers: z.record(z.string(), z.string()),
        body: z.unknown().optional(),
      }),
    }),
  ),
});

const cache = new Map<string, Exchange[]>();

export const recordingNames = () =>
  readdirSync(DIR)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length));

export function recording(name: string): Exchange[] {
  let exchanges = cache.get(name);
  if (!exchanges) {
    const parsed = recordingSchema.parse(JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')));
    exchanges = parsed.exchanges;
    cache.set(name, exchanges);
  }
  return exchanges;
}

export function exchange(name: string, step: string): Exchange {
  const found = recording(name).find((candidate) => candidate.name === step);
  if (!found) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Recording ${name} has no step "${step}"`);
  }
  return found;
}

// A fresh copy, so a test may change it without touching other tests
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the PayPal shape it reads
export function recordedBody<T>(name: string, step: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a recording holds the PayPal answer of that step
  return structuredClone(exchange(name, step).response.body) as T;
}

// The recorded answer as a mockPayPal route
export function recordedReply(name: string, step: string) {
  const { response } = exchange(name, step);
  return {
    status: response.status,
    headers: response.headers,
    ...(response.body === undefined ? {} : { body: structuredClone(response.body) }),
  };
}

type Money = { currency_code: string; value: string };
export type Breakdown = Record<string, Money>;
type Payment = Record<string, unknown> & {
  seller_receivable_breakdown?: Breakdown;
  seller_payable_breakdown?: Breakdown;
};
type Payments = {
  authorizations?: Payment[];
  captures?: Payment[];
  refunds?: Payment[];
};
type RecordedOrder = Record<string, unknown> & {
  id: string;
  status: string;
  purchase_units: (Record<string, unknown> & { payments?: Payments })[];
};

// Where each PayPal state was recorded: [recording, step]
const ORDERS = {
  CREATED: ['order-created', 'get order without payment source'],
  PAYER_ACTION_REQUIRED: ['order-created', 'get order'],
  APPROVED: ['authorize-capture-refund', 'get order approved'],
  COMPLETED: ['authorize-capture-refund', 'get order captured'],
} as const;
const AUTHORIZATIONS = {
  CREATED: ['authorize-capture-refund', 'get order authorized'],
  CAPTURED: ['authorize-capture-refund', 'get order captured'],
  VOIDED: ['void-authorization', 'get order after void'],
} as const;
const CAPTURES = {
  COMPLETED: ['authorize-capture-refund', 'get order captured'],
  PARTIALLY_REFUNDED: ['authorize-capture-refund', 'get order partially refunded'],
  REFUNDED: ['authorize-capture-refund', 'get order refunded'],
} as const;

export type RecordedOrderStatus = keyof typeof ORDERS;
export type RecordedAuthorizationStatus = keyof typeof AUTHORIZATIONS;
export type RecordedCaptureStatus = keyof typeof CAPTURES;

export function recordedOrder(status: RecordedOrderStatus): RecordedOrder {
  const [name, step] = ORDERS[status];
  return recordedBody(name, step);
}

const paymentOf = (kind: keyof Payments, [name, step]: readonly [string, string]) => {
  const payment = recordedBody<RecordedOrder>(name, step).purchase_units[0]?.payments?.[kind]?.[0];
  if (!payment) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Recording ${name} "${step}" has no ${kind}`);
  }
  return payment;
};

export const isRecordedAuthorizationStatus = (status: string): status is RecordedAuthorizationStatus =>
  Object.hasOwn(AUTHORIZATIONS, status);
export const isRecordedCaptureStatus = (status: string): status is RecordedCaptureStatus =>
  Object.hasOwn(CAPTURES, status);
export const isRecordedOrderStatus = (status: string): status is RecordedOrderStatus => Object.hasOwn(ORDERS, status);

export const recordedAuthorization = (status: RecordedAuthorizationStatus) =>
  paymentOf('authorizations', AUTHORIZATIONS[status]);
export const recordedCapture = (status: RecordedCaptureStatus) => paymentOf('captures', CAPTURES[status]);
// The first refund (3.00 EUR) as the order lists it
export const recordedRefund = () => paymentOf('refunds', CAPTURES.PARTIALLY_REFUNDED);

export function breakdownOf(payment: Payment): Breakdown {
  const breakdown = payment.seller_receivable_breakdown ?? payment.seller_payable_breakdown;
  if (!breakdown) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Recorded payment ${String(payment['id'])} has no breakdown`);
  }
  return breakdown;
}

const EVENTS: Record<string, readonly [string, string]> = {
  'CHECKOUT.ORDER.APPROVED': ['authorize-capture-refund', 'event CHECKOUT.ORDER.APPROVED'],
  'PAYMENT.AUTHORIZATION.CREATED': ['authorize-capture-refund', 'event PAYMENT.AUTHORIZATION.CREATED'],
  'PAYMENT.AUTHORIZATION.VOIDED': ['void-authorization', 'event PAYMENT.AUTHORIZATION.VOIDED'],
  'PAYMENT.CAPTURE.COMPLETED': ['authorize-capture-refund', 'event PAYMENT.CAPTURE.COMPLETED'],
  'PAYMENT.CAPTURE.REFUNDED': ['authorize-capture-refund', 'event PAYMENT.CAPTURE.REFUNDED'],
};

// A webhook event PayPal sent for one of our orders, or else the simulator's sample of that type
export function recordedEvent(
  type: string,
): Record<string, unknown> & { event_type: string; resource: Record<string, unknown> } {
  const [name, step] = EVENTS[type] ?? ['webhook-events-simulated', type];
  return recordedBody(name, step);
}

type TransactionInfo = Record<string, unknown> & { transaction_event_code: string; transaction_status: string };
type SearchPage = Record<string, unknown> & { transaction_details: { transaction_info: TransactionInfo }[] };

// One Transaction Search row per event code and status, as PayPal listed it (T0006 S, T0200 S, T1107 S, T1300 P,
// T1300 S, T1302 V, T1900 S, T9900 S); other codes and statuses are in unrecordable.ts
export function recordedTransaction(code: string, status: string): TransactionInfo | undefined {
  return recordedBody<SearchPage>('transaction-search', 'search').transaction_details.find(
    ({ transaction_info }) =>
      transaction_info.transaction_event_code === code && transaction_info.transaction_status === status,
  )?.transaction_info;
}

// A search answer as PayPal sends it, listing these rows on one page of several
export function recordedSearchPage(rows: { transaction_info: object }[], page = 1, totalPages = 1) {
  return {
    ...recordedBody<SearchPage>('transaction-search', 'search'),
    transaction_details: rows,
    page,
    total_items: rows.length,
    total_pages: totalPages,
  };
}
