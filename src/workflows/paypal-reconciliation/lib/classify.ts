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

function medusaPaymentStateOf(session: SessionState) {
  const { payment } = session;
  const hasOrder = session.order_id !== null;
  const canceled = (payment?.canceled_at ?? null) !== null;
  const captured = (payment?.captured_at ?? null) !== null;
  const medusaAuthorized = payment !== null && !captured && !canceled;
  return { payment, hasOrder, canceled, captured, medusaAuthorized };
}

function unrefundedCaptureOf(
  settledCapture: ReturnType<typeof paypalFactsOf>['settledCapture'],
  payment: SessionState['payment'],
) {
  return (
    settledCapture !== undefined &&
    settledCapture.status !== 'REFUNDED' &&
    settledCapture.amount !== undefined &&
    Number(settledCapture.amount.value) > (payment?.refunded_amount ?? 0) + REFUND_TOLERANCE
  );
}

function captureRowWithoutTransactionOf(session: SessionState, ageOf: (since: Date) => number) {
  return session.payment?.capture_rows.find(
    ({ id, created_at }) =>
      !session.order_capture_ids.includes(id) && created_at !== null && ageOf(created_at) > HEAL_AFTER_MS,
  );
}

function authorizationExpiresAtOf(
  activeAuthorization: ReturnType<typeof paypalFactsOf>['activeAuthorization'],
  authorizedSince: Date,
) {
  return activeAuthorization?.expiration_time
    ? new Date(activeAuthorization.expiration_time)
    : new Date(authorizedSince.getTime() + AUTHORIZATION_HONOR_MS);
}

function classificationOf(session: SessionState, order: PayPalOrderState, now: Date) {
  const facts = paypalFactsOf(order);
  const { activeAuthorization, deadAuthorization, settledCapture } = facts;
  const medusa = medusaPaymentStateOf(session);
  const { payment, medusaAuthorized } = medusa;
  const authorizationLost = deadAuthorization || order.status === 'VOIDED';
  const lostAtPayPal =
    medusaAuthorized && !session.order_canceled && !activeAuthorization && !settledCapture && authorizationLost;
  const ageOf = (since: Date) => now.getTime() - since.getTime();
  const sinceOf = (event: { create_time?: string } | undefined) =>
    new Date(event?.create_time ?? payment?.created_at ?? session.created_at);
  const authorizedSince = sinceOf(activeAuthorization);
  return {
    ...facts,
    ...medusa,
    session,
    now,
    lostAtPayPal,
    ageOf,
    sinceOf,
    authorizedSince,
    unrefundedCapture: unrefundedCaptureOf(settledCapture, payment),
    createdAuthorization: activeAuthorization?.status === 'CREATED' ? activeAuthorization : undefined,
    captureRowWithoutTransaction: captureRowWithoutTransactionOf(session, ageOf),
    expiresAt: authorizationExpiresAtOf(activeAuthorization, authorizedSince),
  };
}

type Classification = ReturnType<typeof classificationOf>;
type FindingRule = (classification: Classification) => FindingKind | undefined;

const authorizationWithoutOrderFinding: FindingRule = ({
  hasOrder,
  captured,
  createdAuthorization,
  holdingCapture,
  ageOf,
  authorizedSince,
}) =>
  !hasOrder && !captured && createdAuthorization && !holdingCapture && ageOf(authorizedSince) > HEAL_AFTER_MS
    ? 'authorization-without-order'
    : undefined;

const captureWithoutOrderFinding: FindingRule = ({ hasOrder, canceled, paidCapture, ageOf, sinceOf }) =>
  !hasOrder && !canceled && paidCapture && ageOf(sinceOf(paidCapture)) > HEAL_AFTER_MS
    ? 'capture-without-order'
    : undefined;

const paymentPendingWithoutOrderFinding: FindingRule = ({
  hasOrder,
  canceled,
  paidCapture,
  pendingPayment,
  ageOf,
  sinceOf,
}) =>
  !hasOrder && !canceled && !paidCapture && pendingPayment && ageOf(sinceOf(pendingPayment)) > HEAL_AFTER_MS
    ? 'payment-pending-without-order'
    : undefined;

const paymentNotRecordedFinding: FindingRule = ({
  hasOrder,
  payment,
  paidCapture,
  createdAuthorization,
  ageOf,
  sinceOf,
}) => {
  const paypalHoldsMoney = paidCapture ?? createdAuthorization;
  return hasOrder && payment === null && paypalHoldsMoney && ageOf(sinceOf(paypalHoldsMoney)) > HEAL_AFTER_MS
    ? 'payment-not-recorded'
    : undefined;
};

const captureMissingAtPayPalFinding: FindingRule = ({ captured, settledCapture }) =>
  captured && !settledCapture ? 'capture-missing-at-paypal' : undefined;

const captureNotRecordedFinding: FindingRule = ({ hasOrder, medusaAuthorized, settledCapture }) =>
  hasOrder && medusaAuthorized && settledCapture ? 'capture-not-recorded' : undefined;

const captureWithoutOrderTransactionFinding: FindingRule = ({
  hasOrder,
  session,
  canceled,
  captured,
  paidCapture,
  captureRowWithoutTransaction,
}) =>
  hasOrder && !session.order_canceled && !canceled && captured && paidCapture && captureRowWithoutTransaction
    ? 'capture-without-order-transaction'
    : undefined;

const refundNotRecordedFinding: FindingRule = ({ payment, refundedAmount }) =>
  payment && refundedAmount > payment.refunded_amount + REFUND_TOLERANCE ? 'refund-not-recorded' : undefined;

// PENDING already counts as refunded; only FAILED/CANCELLED leaves Medusa's booking uncovered
const refundMissingAtPayPalFinding: FindingRule = ({ payment, refundedAmount }) =>
  payment && payment.refunded_amount > refundedAmount + REFUND_TOLERANCE ? 'refund-missing-at-paypal' : undefined;

const canceledOrderNotRefundedFinding: FindingRule = ({ session, unrefundedCapture }) =>
  session.order_canceled && unrefundedCapture ? 'canceled-order-not-refunded' : undefined;

const authorizationLostAtPayPalFinding: FindingRule = ({ lostAtPayPal, session }) => {
  if (lostAtPayPal) {
    return session.payment_link ? 'authorization-lost-at-paypal-payment-link' : 'authorization-lost-at-paypal';
  }
  return undefined;
};

const captureAfterCancelFinding: FindingRule = ({ canceled, holdingCapture }) =>
  canceled && holdingCapture ? 'capture-after-cancel' : undefined;

const canceledOrderAuthorizationOpenFinding: FindingRule = ({
  session,
  medusaAuthorized,
  activeAuthorization,
  holdingCapture,
  settledCapture,
}) =>
  session.order_canceled && medusaAuthorized && activeAuthorization && !holdingCapture && !settledCapture
    ? 'canceled-order-authorization-open'
    : undefined;

const authorizationUncapturedFinding: FindingRule = ({
  medusaAuthorized,
  session,
  holdingCapture,
  lostAtPayPal,
  ageOf,
  authorizedSince,
}) => {
  if (
    medusaAuthorized &&
    !session.order_canceled &&
    !holdingCapture &&
    !lostAtPayPal &&
    ageOf(authorizedSince) > UNCAPTURED_AFTER_MS
  ) {
    return session.payment_link ? 'authorization-uncaptured-payment-link' : 'authorization-uncaptured';
  }
  return undefined;
};

const authorizationExpiringFinding: FindingRule = ({
  medusaAuthorized,
  session,
  holdingCapture,
  lostAtPayPal,
  expiresAt,
  now,
}) => {
  if (
    medusaAuthorized &&
    !session.order_canceled &&
    !holdingCapture &&
    !lostAtPayPal &&
    expiresAt.getTime() - now.getTime() < EXPIRING_WITHIN_MS
  ) {
    return session.payment_link ? 'authorization-expiring-payment-link' : 'authorization-expiring';
  }
  return undefined;
};

const FINDING_RULES: FindingRule[] = [
  authorizationWithoutOrderFinding,
  captureWithoutOrderFinding,
  paymentPendingWithoutOrderFinding,
  paymentNotRecordedFinding,
  captureMissingAtPayPalFinding,
  captureNotRecordedFinding,
  captureWithoutOrderTransactionFinding,
  refundNotRecordedFinding,
  refundMissingAtPayPalFinding,
  canceledOrderNotRefundedFinding,
  authorizationLostAtPayPalFinding,
  captureAfterCancelFinding,
  canceledOrderAuthorizationOpenFinding,
  authorizationUncapturedFinding,
  authorizationExpiringFinding,
];

export function classify(session: SessionState, order: PayPalOrderState, now: Date): FindingKind[] {
  const classification = classificationOf(session, order, now);
  return FINDING_RULES.flatMap((rule) => rule(classification) ?? []);
}

export type CanceledOrderVoidVerdict = 'void' | 'wait' | 'report';

function hasOnlyCreatedAuthorization(order: PayPalOrderState) {
  const { authorizations = [], captures = [] } = order.purchase_units?.[0]?.payments ?? {};
  return captures.length === 0 && authorizations.length === 1 && authorizations[0]?.status === 'CREATED';
}

export function canceledOrderVoidVerdictOf(
  session: SessionState,
  order: PayPalOrderState,
  now: Date,
): CanceledOrderVoidVerdict {
  const { payment, order_canceled_at: canceledAt } = session;
  const voidable =
    session.order_status === 'canceled' &&
    canceledAt !== null &&
    payment?.captured_at === null &&
    payment.canceled_at === null &&
    hasOnlyCreatedAuthorization(order);
  if (!voidable) {
    return 'report';
  }
  if (payment.capture_rows.length > 0) {
    const times = payment.capture_rows.map(({ created_at }) => created_at?.getTime() ?? Number.NaN);
    return now.getTime() - Math.max(...times) < HEAL_AFTER_MS ? 'wait' : 'report';
  }
  return now.getTime() - canceledAt.getTime() < HEAL_AFTER_MS ? 'wait' : 'void';
}
