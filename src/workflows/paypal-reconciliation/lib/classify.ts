import { isDisputeHold, isDisputedCapture, isMedusaRefund, recordedRefundIdOf } from '../../../providers/paypal/client';
import type { FindingKind, PayPalOrderState, PayPalRefund, SessionState } from './types';

export const HEAL_AFTER_MS = 60 * 60 * 1000;
const UNCAPTURED_AFTER_MS = 2 * 24 * 60 * 60 * 1000;
const AUTHORIZATION_HONOR_MS = 29 * 24 * 60 * 60 * 1000;
const EXPIRING_WITHIN_MS = 24 * 60 * 60 * 1000;
const HOLDING_CAPTURES = new Set(['COMPLETED', 'PENDING', 'PARTIALLY_REFUNDED']);
const SETTLED_CAPTURES = new Set(['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
const PAID_CAPTURES = new Set(['COMPLETED', 'PARTIALLY_REFUNDED']);
const ACTIVE_AUTHORIZATIONS = new Set(['CREATED', 'PENDING']);
const FAILED_REFUNDS = new Set(['FAILED', 'CANCELLED']);
const DEAD_AUTHORIZATIONS = new Set(['VOIDED', 'DENIED']);

export function paypalFactsOf(order: PayPalOrderState) {
  const payments = order.purchase_units?.[0]?.payments;
  const authorizations = payments?.authorizations ?? [];
  const captures = payments?.captures ?? [];
  const refunds = payments?.refunds ?? [];
  return {
    activeAuthorization: authorizations.find((authorization) => ACTIVE_AUTHORIZATIONS.has(authorization.status)),
    deadAuthorization: authorizations.some((authorization) => DEAD_AUTHORIZATIONS.has(authorization.status)),
    holdingCapture: captures.find((capture) => HOLDING_CAPTURES.has(capture.status)),
    // a disputed capture is money that was captured and that PayPal holds until the dispute ends
    settledCapture: captures.find((capture) => SETTLED_CAPTURES.has(capture.status) || isDisputedCapture(capture)),
    paidCapture: captures.find((capture) => PAID_CAPTURES.has(capture.status)),
    pendingPayment:
      captures.find((capture) => capture.status === 'PENDING') ??
      authorizations.find((authorization) => authorization.status === 'PENDING'),
    refundedAmount: refunds
      .filter((refund) => !FAILED_REFUNDS.has(refund.status ?? '') && !isDisputeHold(refund, captures))
      .reduce((total, refund) => total + Number(refund.amount?.value ?? 0), 0),
  };
}

export const REFUND_TOLERANCE = 0.005;

export function refundsToRecordOf(session: SessionState, order: PayPalOrderState): PayPalRefund[] {
  const { payment } = session;
  const refunds = order.purchase_units?.[0]?.payments?.refunds ?? [];
  if (!payment?.captured_at || session.order_id === null) {
    return [];
  }
  const candidates = refunds.filter(
    (refund) =>
      refund.status === 'COMPLETED' &&
      !isMedusaRefund(refund) &&
      !payment.refund_keys.some((key) => recordedRefundIdOf(key) === refund.id),
  );
  const candidateTotal = candidates.reduce((total, refund) => total + Number(refund.amount?.value ?? 0), 0);
  const unrecorded = paypalFactsOf(order).refundedAmount - payment.refunded_amount;
  return candidateTotal <= unrecorded + REFUND_TOLERANCE ? candidates : [];
}

export function classify(session: SessionState, order: PayPalOrderState, now: Date): FindingKind[] {
  const {
    activeAuthorization,
    deadAuthorization,
    holdingCapture,
    settledCapture,
    paidCapture,
    pendingPayment,
    refundedAmount,
  } = paypalFactsOf(order);
  const { payment } = session;
  const hasOrder = session.order_id !== null;
  const canceled = (payment?.canceled_at ?? null) !== null;
  const captured = (payment?.captured_at ?? null) !== null;
  const medusaAuthorized = payment !== null && !captured && !canceled;
  const authorizationLost = deadAuthorization || order.status === 'VOIDED';
  const lostAtPayPal =
    medusaAuthorized && !session.order_canceled && !activeAuthorization && !settledCapture && authorizationLost;
  const ageOf = (since: Date) => now.getTime() - since.getTime();
  const sinceOf = (event: { create_time?: string } | undefined) =>
    new Date(event?.create_time ?? payment?.created_at ?? session.created_at);
  const authorizedSince = sinceOf(activeAuthorization);

  const unrefundedCapture =
    settledCapture !== undefined &&
    settledCapture.status !== 'REFUNDED' &&
    settledCapture.amount !== undefined &&
    Number(settledCapture.amount.value) > (payment?.refunded_amount ?? 0) + REFUND_TOLERANCE;

  const findings: FindingKind[] = [];
  const createdAuthorization = activeAuthorization?.status === 'CREATED' ? activeAuthorization : undefined;
  if (!hasOrder && !captured && createdAuthorization && !holdingCapture && ageOf(authorizedSince) > HEAL_AFTER_MS) {
    findings.push('authorization-without-order');
  }
  if (!hasOrder && !canceled && paidCapture && ageOf(sinceOf(paidCapture)) > HEAL_AFTER_MS) {
    findings.push('capture-without-order');
  }
  if (!hasOrder && !canceled && !paidCapture && pendingPayment && ageOf(sinceOf(pendingPayment)) > HEAL_AFTER_MS) {
    findings.push('payment-pending-without-order');
  }
  const paypalHoldsMoney = paidCapture ?? createdAuthorization;
  if (hasOrder && payment === null && paypalHoldsMoney && ageOf(sinceOf(paypalHoldsMoney)) > HEAL_AFTER_MS) {
    findings.push('payment-not-recorded');
  }
  if (captured && !settledCapture) {
    findings.push('capture-missing-at-paypal');
  }
  if (hasOrder && medusaAuthorized && settledCapture) {
    findings.push('capture-not-recorded');
  }
  const captureRowWithoutTransaction = payment?.capture_rows.find(
    ({ id, created_at }) =>
      !session.order_capture_ids.includes(id) && created_at !== null && ageOf(created_at) > HEAL_AFTER_MS,
  );
  if (hasOrder && !session.order_canceled && !canceled && captured && paidCapture && captureRowWithoutTransaction) {
    findings.push('capture-without-order-transaction');
  }
  if (payment && refundedAmount > payment.refunded_amount + REFUND_TOLERANCE) {
    findings.push('refund-not-recorded');
  }
  // PENDING already counts as refunded; only FAILED/CANCELLED leaves Medusa's booking uncovered
  if (payment && payment.refunded_amount > refundedAmount + REFUND_TOLERANCE) {
    findings.push('refund-missing-at-paypal');
  }
  if (session.order_canceled && unrefundedCapture) {
    findings.push('canceled-order-not-refunded');
  }
  if (lostAtPayPal) {
    findings.push(session.payment_link ? 'authorization-lost-at-paypal-payment-link' : 'authorization-lost-at-paypal');
  }
  if (canceled && holdingCapture) {
    findings.push('capture-after-cancel');
  }
  if (session.order_canceled && medusaAuthorized && activeAuthorization && !holdingCapture && !settledCapture) {
    findings.push('canceled-order-authorization-open');
  }
  if (
    medusaAuthorized &&
    !session.order_canceled &&
    !holdingCapture &&
    !lostAtPayPal &&
    ageOf(authorizedSince) > UNCAPTURED_AFTER_MS
  ) {
    findings.push(session.payment_link ? 'authorization-uncaptured-payment-link' : 'authorization-uncaptured');
  }
  const expiresAt = activeAuthorization?.expiration_time
    ? new Date(activeAuthorization.expiration_time)
    : new Date(authorizedSince.getTime() + AUTHORIZATION_HONOR_MS);
  if (
    medusaAuthorized &&
    !session.order_canceled &&
    !holdingCapture &&
    !lostAtPayPal &&
    expiresAt.getTime() - now.getTime() < EXPIRING_WITHIN_MS
  ) {
    findings.push(session.payment_link ? 'authorization-expiring-payment-link' : 'authorization-expiring');
  }
  return findings;
}

export type CanceledOrderVoidVerdict = 'void' | 'wait' | 'report';

export function canceledOrderVoidVerdictOf(
  session: SessionState,
  order: PayPalOrderState,
  now: Date,
): CanceledOrderVoidVerdict {
  const { payment, order_canceled_at: canceledAt } = session;
  const { authorizations = [], captures = [] } = order.purchase_units?.[0]?.payments ?? {};
  const voidable =
    session.order_status === 'canceled' &&
    canceledAt !== null &&
    payment?.captured_at === null &&
    payment.canceled_at === null &&
    captures.length === 0 &&
    authorizations.length === 1 &&
    authorizations[0]?.status === 'CREATED';
  if (!voidable) {
    return 'report';
  }
  if (payment.capture_rows.length > 0) {
    const times = payment.capture_rows.map(({ created_at }) => created_at?.getTime() ?? Number.NaN);
    return now.getTime() - Math.max(...times) < HEAL_AFTER_MS ? 'wait' : 'report';
  }
  return now.getTime() - canceledAt.getTime() < HEAL_AFTER_MS ? 'wait' : 'void';
}
