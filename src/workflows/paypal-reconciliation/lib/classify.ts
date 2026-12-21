import {
  isDisputeHold,
  isDisputedCapture,
  isMedusaRefund,
  listOf,
  present,
  primitiveOf,
  recordedRefundIdOf,
} from '../../../providers/paypal/client';
import type { FindingKind, PayPalOrderState, PayPalRefund, SessionState } from './types';

export const HEAL_AFTER_MS = 60 * 60 * 1000;
const REFUND_ANSWER_WAIT_MS = 15 * 60 * 1000;
const UNCAPTURED_AFTER_MS = 2 * 24 * 60 * 60 * 1000;
const AUTHORIZATION_HONOR_MS = 29 * 24 * 60 * 60 * 1000;
const EXPIRING_WITHIN_MS = 24 * 60 * 60 * 1000;
const HOLDING_CAPTURES = new Set<unknown>(['COMPLETED', 'PENDING', 'PARTIALLY_REFUNDED']);
const SETTLED_CAPTURES = new Set<unknown>(['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
const PAID_CAPTURES = new Set<unknown>(['COMPLETED', 'PARTIALLY_REFUNDED']);
const ACTIVE_AUTHORIZATIONS = new Set<unknown>(['CREATED', 'PENDING']);
const FAILED_REFUNDS = new Set<unknown>(['FAILED', 'CANCELLED']);
const PENDING = new Set<unknown>(['PENDING']);
const DEAD_AUTHORIZATIONS = new Set<unknown>(['VOIDED', 'DENIED']);

type WithStatus = { status?: unknown } | null | undefined;

const withStatusIn = <T extends WithStatus>(statuses: ReadonlySet<unknown>, payments: T[]) =>
  payments.find((payment) => statuses.has(present(payment).status));

function refundedAmountOf(refunds: PayPalRefund[]) {
  return refunds.reduce((total, refund) => total + Number(refund.amount?.value ?? 0), 0);
}

export function paypalFactsOf(order: PayPalOrderState) {
  const payments = order.purchase_units?.[0]?.payments;
  const authorizations = listOf(payments?.authorizations);
  const activeAuthorization = withStatusIn(ACTIVE_AUTHORIZATIONS, authorizations);
  const deadAuthorization = withStatusIn(DEAD_AUTHORIZATIONS, authorizations);
  const captures = listOf(payments?.captures);
  const countedRefunds = listOf(payments?.refunds).flatMap((listedRefund) => {
    const refund = present(listedRefund);
    return FAILED_REFUNDS.has(refund.status) || isDisputeHold(refund, captures) ? [] : [refund];
  });
  return {
    authorizations,
    activeAuthorization,
    deadAuthorization,
    holdingCapture: withStatusIn(HOLDING_CAPTURES, captures),
    settledCapture: captures.find((capture) => SETTLED_CAPTURES.has(capture?.status) || isDisputedCapture(capture)),
    paidCapture: withStatusIn(PAID_CAPTURES, captures),
    pendingPayment: withStatusIn(PENDING, captures) ?? withStatusIn(PENDING, authorizations),
    refundedAmount: refundedAmountOf(countedRefunds),
  };
}

export const REFUND_TOLERANCE = 0.005;

export function refundsToRecordOf(session: SessionState, order: PayPalOrderState): PayPalRefund[] {
  const { payment } = session;
  if (!payment?.captured_at || session.order_id === null) {
    return [];
  }
  const refunds = listOf(order.purchase_units?.[0]?.payments?.refunds);
  const candidates = refunds.flatMap((listedRefund) => {
    const refund = present(listedRefund);
    const isUnrecorded =
      refund.status === 'COMPLETED' &&
      !isMedusaRefund(refund) &&
      !payment.refund_keys.some((key) => recordedRefundIdOf(key) === refund.id);
    return isUnrecorded ? [refund] : [];
  });
  const unrecorded = paypalFactsOf(order).refundedAmount - payment.refunded_amount;
  return refundedAmountOf(candidates) <= unrecorded + REFUND_TOLERANCE ? candidates : [];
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
    settledCapture &&
    settledCapture.status !== 'REFUNDED' &&
    settledCapture.amount !== undefined &&
    Number(present(settledCapture.amount).value) > (payment?.refunded_amount ?? 0) + REFUND_TOLERANCE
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
    ? new Date(primitiveOf(activeAuthorization.expiration_time))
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
  const recordedAt = payment?.created_at ?? session.created_at;
  const sinceOf = (event: { create_time?: unknown } | null | undefined) =>
    (event?.create_time ?? null) === null ? recordedAt : new Date(primitiveOf(event?.create_time));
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

const refundMissingAtPayPalFinding: FindingRule = ({ payment, refundedAmount, ageOf }) => {
  const latestPendingAt = payment?.latest_pending_refund_at;
  const awaitsAnswer = latestPendingAt && ageOf(latestPendingAt) <= REFUND_ANSWER_WAIT_MS;
  return payment && !awaitsAnswer && payment.refunded_amount > refundedAmount + REFUND_TOLERANCE
    ? 'refund-missing-at-paypal'
    : undefined;
};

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

type CanceledOrderVoidVerdict = 'void' | 'wait' | 'report';

function hasOnlyCreatedAuthorization(order: PayPalOrderState) {
  const { authorizations = [], captures = [] } = order.purchase_units?.[0]?.payments ?? {};
  return (
    present(captures).length === 0 && present(authorizations).length === 1 && authorizations?.[0]?.status === 'CREATED'
  );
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
