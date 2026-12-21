import { createHash } from 'node:crypto';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { PayPalAmount, PayPalLinks } from './types';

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

type CustomId = Pick<PayPalRefundDetails, 'custom_id'>;
export const DisputableCapture = z.looseObject({
  status: z.string().optional(),
  status_details: z.looseObject({ reason: z.string().optional() }).optional(),
});
type DisputableCapture = z.output<typeof DisputableCapture>;

export function isMedusaRefund(refund: CustomId): boolean {
  return refund.custom_id === MEDUSA_REFUND_MARKER || refund.custom_id?.startsWith(MEDUSA_REFUND_PREFIX) === true;
}

// PayPal keeps a capture PENDING with one of these reasons while the buyer disputes it
const DISPUTE_REASONS = new Set(['BUYER_COMPLAINT', 'CHARGEBACK']);

export const isDisputedCapture = (capture: DisputableCapture) =>
  capture.status === 'PENDING' && DISPUTE_REASONS.has(capture.status_details?.reason ?? '');

// While a capture is disputed PayPal lists the money it holds back as a PENDING refund Medusa did not make; it is not a refund
export const isDisputeHold = (
  refund: Pick<PayPalRefundDetails, 'status' | 'custom_id'>,
  captures: DisputableCapture[],
) => refund.status === 'PENDING' && !isMedusaRefund(refund) && captures.some(isDisputedCapture);

export function medusaRefundKeyOf(refund: CustomId): string | undefined {
  return refund.custom_id?.startsWith(MEDUSA_REFUND_PREFIX)
    ? refund.custom_id.slice(MEDUSA_REFUND_PREFIX.length)
    : undefined;
}

const RECORDED_KEY_PREFIX = 'paypal-refund:';

// With the amount in the key, Medusa never meets the key with another amount, which it refuses even after a failed attempt
export const recordedRefundKeyOf = (paypalRefundId: string | undefined, value?: string) =>
  `${RECORDED_KEY_PREFIX}${paypalRefundId}${value === undefined ? '' : `:${value}`}`;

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

export const PayPalRefundDetails = z.looseObject({
  id: z.string(),
  status: z.string().optional(),
  amount: PayPalAmount.optional(),
  custom_id: z.string().optional(),
  seller_payable_breakdown: z.unknown().optional(),
  links: PayPalLinks.optional(),
});
export type PayPalRefundDetails = z.output<typeof PayPalRefundDetails>;

type RecordableRefund = Pick<PayPalRefundDetails, 'id' | 'status' | 'amount' | 'links'>;

const refusal = (refund: Pick<PayPalRefundDetails, 'id'>, reason: string) =>
  new MedusaError(MedusaError.Types.NOT_ALLOWED, `PayPal refund ${refund.id} cannot be recorded in Medusa: ${reason}`);

type RecordingExpectation = {
  captureId: string;
  value: string;
  currencyCode: string;
  knownIds: string[];
  replacement?: { failedIds: string; bookableValue: string } | undefined;
};

const FAILED_AT = 'that Medusa booked and that failed at PayPal';

export function assertRecordable(refund: RecordableRefund, expected: RecordingExpectation): void {
  assertUnbookedCompletedRefundOfCapture(refund, expected);
  assertBookableAmount(refund, expected);
}

function assertUnbookedCompletedRefundOfCapture(refund: RecordableRefund, expected: RecordingExpectation): void {
  const capturePath = `/v2/payments/captures/${expected.captureId}`;
  const belongsToCapture = refund.links?.some(
    (link) => link.rel === 'up' && new URL(link.href).pathname === capturePath,
  );
  if (!belongsToCapture) {
    throw refusal(refund, `it does not belong to capture ${expected.captureId}`);
  }
  if (refund.status !== 'COMPLETED') {
    throw refusal(refund, `its status is ${refund.status ?? 'unknown'}, only COMPLETED refunds are recorded`);
  }
  if (expected.knownIds.includes(refund.id)) {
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
    : `amount ${refund.amount?.value} ${refund.amount?.currency_code} differs from the request`;
}
