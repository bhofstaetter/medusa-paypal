import { MedusaError } from '@medusajs/framework/utils';

import { formatAmount } from './amount';
import { PayPalApiError, pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import {
  assertRecordable,
  bookedRefundValuesOf,
  isDisputeHold,
  isMedusaRefund,
  medusaRefundCustomIdOf,
  medusaRefundKeyOf,
  recordedRefundKeyOf,
  refundIdsOf,
} from './refunds';
import type { PayPalRefundDetails } from './refunds';
import { requireString } from './session-data';

const VOID_REFUND_STATUSES = new Set(['FAILED', 'CANCELLED']);

type OrderRefunds = {
  purchase_units?: {
    payments?: {
      captures?: { status?: string; status_details?: { reason?: string } }[];
      refunds?: PayPalRefundDetails[];
    };
  }[];
};

const isVoid = (refund: PayPalRefundDetails) => VOID_REFUND_STATUSES.has(refund.status ?? '');

const centsOfValue = (value: string | undefined) => Math.round(Number(value) * 100);

const centsOf = (refunds: PayPalRefundDetails[]) =>
  refunds.reduce((total, refund) => total + centsOfValue(refund.amount?.value), 0);

async function bookingGapOf(client: PayPalClient, data: Record<string, unknown>) {
  const orderId = pathId('order', requireString(data, 'paypal_order_id'));
  const order = await client.request<OrderRefunds>('get order', 'GET', `/v2/checkout/orders/${orderId}`);
  const payments = order.purchase_units?.[0]?.payments;
  const captures = payments?.captures ?? [];
  const refunds = (payments?.refunds ?? []).filter((refund) => !isDisputeHold(refund, captures));
  const knownIds = refundIdsOf(data);
  const bookedValues = bookedRefundValuesOf(data);
  const known = refunds.filter((refund) => knownIds.includes(refund.id));
  const live = refunds.filter((refund) => !isVoid(refund));
  const bookedCents = known.reduce(
    (total, refund) => total + centsOfValue(bookedValues[refund.id] ?? refund.amount?.value),
    0,
  );
  return {
    live,
    unbooked: live.filter((refund) => !knownIds.includes(refund.id)),
    failedBooked: known.filter(isVoid),
    uncoveredCents: centsOf(live) - bookedCents,
  };
}

const idsOf = (refunds: PayPalRefundDetails[]) => refunds.map((refund) => refund.id).join(', ');

const recordedKeysOf = (refunds: PayPalRefundDetails[]) =>
  refunds.map((refund) => recordedRefundKeyOf(refund.id)).join(', ');

type BookingGap = Awaited<ReturnType<typeof bookingGapOf>>;

// an unbooked Medusa refund may be booked in Medusa already (id lost to a concurrent refund), so it never covers another refund
function bookableCentsOf(refund: PayPalRefundDetails, { unbooked, uncoveredCents }: BookingGap) {
  const otherMedusaRefunds = unbooked.filter((other) => isMedusaRefund(other) && other.id !== refund.id);
  return Math.min(centsOf([refund]), uncoveredCents - centsOf(otherMedusaRefunds));
}

const valueOfCents = (cents: number, currencyCode: string) =>
  cents > 0 ? formatAmount(cents / 100, currencyCode) : '0';

export async function confirmExternalRefund(
  client: PayPalClient,
  refundId: string,
  data: Record<string, unknown>,
  expected: { captureId: string; value: string; currencyCode: string },
): Promise<PayPalRefundDetails> {
  const refund = await client.request<PayPalRefundDetails>(
    'get refund',
    'GET',
    `/v2/payments/refunds/${pathId('payment', refundId)}`,
  );
  const gap = await bookingGapOf(client, data);
  const replacement =
    gap.failedBooked.length > 0
      ? {
          failedIds: idsOf(gap.failedBooked),
          bookableValue: valueOfCents(bookableCentsOf(refund, gap), expected.currencyCode),
        }
      : undefined;
  assertRecordable(refund, { ...expected, knownIds: refundIdsOf(data), replacement });
  return refund;
}

const ONLY_IF_MEDUSA_SHOWS_LESS = 'if Medusa shows less refunded for this payment than PayPal';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SUFFIX_IF_KEY_LOCKED =
  'if Medusa answers that the key already exists for a different amount, append a suffix such as :2 to the key';
const IF_MEDUSA_SHOWS_AS_MUCH =
  'if Medusa shows as much refunded as PayPal, refund further amounts of this payment directly in PayPal; reconciliation records them';

function unbookedMedusaRefundAdviceOf(refund: PayPalRefundDetails): string {
  const intro = `PayPal holds refund ${refund.id} of another Medusa refund that Medusa has not booked yet; if a refund is in progress retry shortly, otherwise`;
  const recordedKey = recordedRefundKeyOf(refund.id);
  const key = medusaRefundKeyOf(refund);
  if (key === undefined) {
    return `${intro} ${ONLY_IF_MEDUSA_SHOWS_LESS}, record it with idempotency key ${recordedKey} (${SUFFIX_IF_KEY_LOCKED}); ${IF_MEDUSA_SHOWS_AS_MUCH}`;
  }
  const isHash = SHA256_HEX.test(key);
  const keyHint = `without a key: with id ${key}${isHash ? '; a 64-character hex value is the SHA-256 of the key' : ''}`;
  const hashFallback = isHash
    ? ` (if only the SHA-256 is known: only ${ONLY_IF_MEDUSA_SHOWS_LESS}, use idempotency key ${recordedKey} instead, with a suffix such as :2 if Medusa answers that it already exists for a different amount)`
    : '';
  return `${intro} look in Medusa for a refund of this payment with idempotency key ${key} (${keyHint}): if it is booked, do not record ${refund.id} and refund further amounts of this payment directly in PayPal, reconciliation records them; if there is none, send the refund again with idempotency key ${key} and amount ${refund.amount?.value} ${refund.amount?.currency_code}${hashFallback}`;
}

function lockedMessageOf(gap: BookingGap, currencyCode: string): string {
  const otherMedusaRefunds = gap.unbooked.filter(isMedusaRefund);
  const madeInPayPal = gap.unbooked.filter((refund) => !isMedusaRefund(refund));
  const replacesFailed = gap.failedBooked.length > 0;
  const bookable = replacesFailed ? madeInPayPal.find((refund) => bookableCentsOf(refund, gap) > 0) : madeInPayPal[0];
  if (!bookable) {
    const replaced =
      madeInPayPal.length > 0
        ? `PayPal refunds ${idsOf(madeInPayPal)} replace refunds ${idsOf(gap.failedBooked)} that Medusa booked and that failed at PayPal; `
        : '';
    return `${replaced}${otherMedusaRefunds.map(unbookedMedusaRefundAdviceOf).join('; ')}`;
  }
  const otherMedusaNote =
    otherMedusaRefunds.length > 0
      ? `; PayPal also holds refund ${idsOf(otherMedusaRefunds)} of another Medusa refund: do not record it now, once the refunds above are recorded a retry tells how to handle it`
      : '';
  if (replacesFailed) {
    const excess = valueOfCents(bookableCentsOf(bookable, gap), currencyCode);
    return `PayPal refunds ${idsOf(madeInPayPal)} exceed refunds ${idsOf(gap.failedBooked)} that Medusa booked and that failed at PayPal; ${ONLY_IF_MEDUSA_SHOWS_LESS}, record ${bookable.id} with idempotency key ${recordedRefundKeyOf(bookable.id)} and amount ${excess} ${currencyCode} (${SUFFIX_IF_KEY_LOCKED})${otherMedusaNote}`;
  }
  return `PayPal holds refund ${idsOf(madeInPayPal)} that Medusa has not booked; ${ONLY_IF_MEDUSA_SHOWS_LESS}, record it first with idempotency key ${recordedKeysOf(madeInPayPal)} (${SUFFIX_IF_KEY_LOCKED}), then refund only what is still owed; ${IF_MEDUSA_SHOWS_AS_MUCH}${otherMedusaNote}`;
}

function assertNotRecordedSeparately(refundId: string, data: Record<string, unknown>, captureId: string): void {
  if (Object.hasOwn(bookedRefundValuesOf(data), refundId)) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `PayPal refund ${refundId} of this Medusa refund is already booked in Medusa under idempotency key ${recordedRefundKeyOf(refundId)}; do not retry it (capture ${captureId})`,
    );
  }
}

type RefundRequest = { captureId: string; value: string; currencyCode: string };

function refusedRefundOf(error: PayPalApiError, { captureId, value, currencyCode }: RefundRequest): MedusaError {
  const advice = error.hasIssue('REFUND_AMOUNT_EXCEEDED')
    ? `: the amount exceeds what is left to refund on capture ${captureId} at PayPal; refund at most the rest, with a new idempotency key if the request carried one`
    : '';
  return new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `${error.message}; PayPal refunded nothing of ${value} ${currencyCode}${advice}`,
  );
}

async function postRefund(
  client: PayPalClient,
  refundPath: string,
  request: RefundRequest,
  options: Parameters<PayPalClient['request']>[3],
): Promise<PayPalRefundDetails> {
  try {
    return await client.request<PayPalRefundDetails>('refund', 'POST', refundPath, options);
  } catch (error) {
    // PayPal's refund spec documents 422 as failed business validation: no refund was created
    if (error instanceof PayPalApiError && error.httpStatus === 422) {
      throw refusedRefundOf(error, request);
    }
    throw error;
  }
}

export async function createRefund(
  client: PayPalClient,
  data: Record<string, unknown>,
  request: { captureId: string; value: string; currencyCode: string; idempotencyKey: string },
): Promise<PayPalRefundDetails> {
  const { captureId, value, currencyCode, idempotencyKey } = request;
  const refundPath = `/v2/payments/captures/${pathId('payment', captureId)}/refund`;
  const customId = medusaRefundCustomIdOf(idempotencyKey);
  const gap = await bookingGapOf(client, data);
  const sameMedusaRefund = gap.live.find((refund) => refund.custom_id === customId);
  if (sameMedusaRefund) {
    assertNotRecordedSeparately(sameMedusaRefund.id, data, captureId);
    return sameMedusaRefund;
  }
  const covered = gap.uncoveredCents <= 0;
  if (!covered) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `${lockedMessageOf(gap, currencyCode)} (capture ${captureId})`,
    );
  }
  const refund = await postRefund(client, refundPath, request, {
    body: { amount: { value, currency_code: currencyCode }, custom_id: customId },
    requestId: `${requireString(data, 'session_id')}-refund-${idempotencyKey}`,
    representation: true,
  });
  if (isVoid(refund)) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `PayPal refund ${refund.id} of capture ${captureId} ended with status ${refund.status}`,
    );
  }
  return refund;
}
