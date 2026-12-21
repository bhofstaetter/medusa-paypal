import { createHash } from 'node:crypto';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { listOf, listed, optionalText, present, readable } from './answer';
import type { Listed } from './answer';
import { PayPalAmount, PayPalLink } from './types';

const MEDUSA_REFUND_MARKER = 'medusa-refund';
const MEDUSA_REFUND_PREFIX = `${MEDUSA_REFUND_MARKER}.`;
// PayPal accepts 127 characters (refund_request.custom_id) and echoes only these (refund.custom_id pattern)
const CUSTOM_ID_MAX_LENGTH = 127;
const ECHOED_CUSTOM_ID = /^[A-Za-z0-9_.,-]+$/;

export function medusaRefundCustomIdOf(idempotencyKey: string): string {
  const plain = `${MEDUSA_REFUND_PREFIX}${idempotencyKey}`;
  const fits = plain.length <= CUSTOM_ID_MAX_LENGTH && ECHOED_CUSTOM_ID.test(idempotencyKey);
  return fits ? plain : `${MEDUSA_REFUND_PREFIX}${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}

type CustomId = Partial<Pick<PayPalRefundDetails, 'custom_id'>>;
export const DisputableCapture = readable(
  z.object({
    status: z.unknown().optional(),
    status_details: readable(z.object({ reason: z.unknown().optional() })).nullish(),
  }),
);
type DisputableCapture = z.output<typeof DisputableCapture>;

export function isMedusaRefund(refund: CustomId): boolean {
  const customId = optionalText(refund.custom_id);
  return customId === MEDUSA_REFUND_MARKER || customId?.startsWith(MEDUSA_REFUND_PREFIX) === true;
}

// PayPal keeps a capture PENDING with one of these reasons while the buyer disputes it
const DISPUTE_REASONS = new Set<unknown>(['BUYER_COMPLAINT', 'CHARGEBACK']);

export function isDisputedCapture(listedCapture: DisputableCapture | null | undefined): boolean {
  const capture = present(listedCapture);
  return capture.status === 'PENDING' && DISPUTE_REASONS.has(capture.status_details?.reason);
}

export const isDisputeHold = (
  refund: Partial<Pick<PayPalRefundDetails, 'status' | 'custom_id'>>,
  captures: Listed<DisputableCapture>,
) => refund.status === 'PENDING' && !isMedusaRefund(refund) && listOf(captures).some(isDisputedCapture);

export function medusaRefundKeyOf(refund: CustomId): string | undefined {
  const customId = optionalText(refund.custom_id);
  return customId?.startsWith(MEDUSA_REFUND_PREFIX) ? customId.slice(MEDUSA_REFUND_PREFIX.length) : undefined;
}

const RECORDED_KEY_PREFIX = 'paypal-refund:';

export function recordedRefundKeyOf(paypalRefundId: unknown, value?: unknown): string {
  const key = `${RECORDED_KEY_PREFIX}${String(paypalRefundId)}`;
  const keyWithValue = `${key}:${String(value)}`;
  return value === undefined ? key : keyWithValue;
}

export function recordedRefundIdOf(idempotencyKey: string | undefined): string | undefined {
  const suffixed = idempotencyKey?.startsWith(RECORDED_KEY_PREFIX)
    ? idempotencyKey.slice(RECORDED_KEY_PREFIX.length)
    : '';
  // paypal-refund:<id>:<amount>; older keys carry nothing or a counter such as :2 after the id
  const id = suffixed.split(':')[0] ?? '';
  return id === '' ? undefined : id;
}

export function refundIdsOf(data: Record<string, unknown> | undefined): string[] {
  const ids = data?.['paypal_refund_ids'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

export function bookedRefundValuesOf(data: Record<string, unknown> | undefined): Record<string, string> {
  const values = data?.['paypal_refund_booked_values'];
  const entries = values !== null && typeof values === 'object' ? Object.entries(values) : [];
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export const PayPalRefundDetails = z.object({
  id: z.unknown(),
  status: z.unknown(),
  amount: PayPalAmount,
  custom_id: z.unknown(),
  seller_payable_breakdown: z.unknown(),
  links: listed(PayPalLink),
});
export type PayPalRefundDetails = z.output<typeof PayPalRefundDetails>;

type RecordableRefund = Pick<PayPalRefundDetails, 'id' | 'status' | 'amount' | 'links'>;

const refusal = (refund: Pick<PayPalRefundDetails, 'id'>, reason: string) =>
  new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `PayPal refund ${String(refund.id)} cannot be recorded in Medusa: ${reason}`,
  );

export type PayPalRefundRequest = { captureId: string; value: string; currencyCode: string };

type RecordingExpectation = PayPalRefundRequest & {
  knownIds: string[];
  replacement?: { failedIds: string; bookableValue: string } | undefined;
};

const FAILED_AT = 'that Medusa booked and that failed at PayPal';

export function assertRecordable(refund: RecordableRefund, expected: RecordingExpectation): void {
  assertUnbookedCompletedRefundOfCapture(refund, expected);
  assertBookableAmount(refund, expected);
}

const statusOf = ({ status }: RecordableRefund) => ((status ?? null) === null ? 'unknown' : String(status));

function assertUnbookedCompletedRefundOfCapture(refund: RecordableRefund, expected: RecordingExpectation): void {
  const capturePath = `/v2/payments/captures/${expected.captureId}`;
  const belongsToCapture = listOf(refund.links).some((listedLink) => {
    const link = present(listedLink);
    return link.rel === 'up' && present(URL.parse(String(link.href))).pathname === capturePath;
  });
  if (!belongsToCapture) {
    throw refusal(refund, `it does not belong to capture ${expected.captureId}`);
  }
  if (refund.status !== 'COMPLETED') {
    throw refusal(refund, `its status is ${statusOf(refund)}, only COMPLETED refunds are recorded`);
  }
  if (expected.knownIds.some((knownId) => knownId === refund.id)) {
    throw refusal(refund, 'Medusa already booked it');
  }
}

function assertBookableAmount(refund: RecordableRefund, expected: RecordingExpectation): void {
  const { replacement } = expected;
  if (replacement && !(Number(replacement.bookableValue) > 0)) {
    throw refusal(refund, `it replaces refunds ${replacement.failedIds} ${FAILED_AT}`);
  }
  const matches =
    refund.amount?.currency_code === expected.currencyCode &&
    expected.value === (replacement?.bookableValue ?? refund.amount.value);
  if (!matches) {
    throw refusal(refund, amountMismatchReasonOf(refund, expected));
  }
}

function amountMismatchReasonOf(refund: RecordableRefund, { value, currencyCode, replacement }: RecordingExpectation) {
  return replacement
    ? `amount ${value} ${currencyCode} differs from the ${replacement.bookableValue} ${currencyCode} not covered by refunds ${replacement.failedIds} ${FAILED_AT}; record it with idempotency key ${recordedRefundKeyOf(refund.id, replacement.bookableValue)} and amount ${replacement.bookableValue} ${currencyCode}`
    : `amount ${String(refund.amount?.value)} ${String(refund.amount?.currency_code)} differs from the request`;
}
