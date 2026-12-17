import type { AuthorizePaymentOutput, PaymentSessionStatus } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { receivableFeesOf } from './fees';
import { requireString, sessionDataOf } from './session-data';
import type { PayPalOrder, PayPalOrderPayment } from './types';

function paymentsOf(order: PayPalOrder) {
  return order.purchase_units?.[0]?.payments;
}

export function authorizationOf(order: PayPalOrder) {
  return paymentsOf(order)?.authorizations?.[0];
}

const createTimeOf = (authorization: PayPalOrderPayment) => Date.parse(authorization.create_time ?? '') || 0;

const newestOf = (authorizations: PayPalOrderPayment[]) =>
  authorizations.reduce<PayPalOrderPayment | undefined>(
    (newest, candidate) => (newest && createTimeOf(newest) > createTimeOf(candidate) ? newest : candidate),
    undefined,
  );

export function capturableAuthorizationOf(order: PayPalOrder) {
  return newestOf(
    (paymentsOf(order)?.authorizations ?? []).filter((authorization) => authorization.status === 'CREATED'),
  );
}

const NO_LONGER_CAPTURABLE =
  'the payment can no longer be captured; for a checkout order cancel the order and let the customer order again, for a payment link do not cancel the order (that also refunds the paid main payment), abandon the link payment in the payment link widget on the order and create a new payment link (if that action is missing or refuses, e.g. after a failed or pending capture, check the payment in PayPal and settle it there; do not cancel the order)';

const reportedAs = (kind: string) =>
  `; the hourly reconciliation reports it as ${kind}, for a payment link as ${kind}-payment-link`;

function unusableAuthorizationOf({ id, status }: PayPalOrderPayment): string {
  if (status === 'VOIDED') {
    return `authorization ${id} was voided at PayPal, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-lost-at-paypal')}`;
  }
  if (status === 'DENIED') {
    return `authorization ${id} was denied by PayPal, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-lost-at-paypal')}`;
  }
  return status === 'PENDING'
    ? `authorization ${id} is still PENDING at PayPal while PayPal reviews it; capture again once PayPal has approved it`
    : `authorization ${id} has status ${status} at PayPal, ${NO_LONGER_CAPTURABLE}`;
}

export function noCapturableAuthorizationError(order: PayPalOrder): MedusaError {
  const latest = newestOf(paymentsOf(order)?.authorizations ?? []);
  const reason = latest ? unusableAuthorizationOf(latest) : `PayPal lists no authorization, ${NO_LONGER_CAPTURABLE}`;
  return new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `PayPal order ${order.id} has no capturable authorization: ${reason}`,
  );
}

const HONOR_PERIOD_MS = 3 * 24 * 60 * 60 * 1000;

export function isPastHonorPeriod(authorization: PayPalOrderPayment): boolean {
  const createdAt = Date.parse(authorization.create_time ?? '');
  return Date.now() - createdAt > HONOR_PERIOD_MS;
}

export function isExpired(authorization: PayPalOrderPayment): boolean {
  return Date.parse(authorization.expiration_time ?? '') <= Date.now();
}

// 1 h margin after expiration_time against clock skew between PayPal and this server
const CLOCK_SKEW_MS = 60 * 60 * 1000;

export function holdsNoMoney(authorization: PayPalOrderPayment, now: Date = new Date()): boolean {
  const dead = ['VOIDED', 'DENIED'].includes(authorization.status);
  const expiredAt = Date.parse(authorization.expiration_time ?? '') + CLOCK_SKEW_MS;
  return dead || (authorization.status === 'CREATED' && expiredAt <= now.getTime());
}

// An empty list does not count as dead: then it is unknown whether PayPal holds anything
export function holdsNoMoneyAnywhere(order: PayPalOrder): boolean {
  const authorizations = paymentsOf(order)?.authorizations ?? [];
  return authorizations.length > 0 && authorizations.every((authorization) => holdsNoMoney(authorization));
}

export function expiredError(authorizationId: string): MedusaError {
  return new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `PayPal authorization ${authorizationId} expired or voided, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-uncaptured')}`,
  );
}

export function firstCaptureOf(order: PayPalOrder) {
  return paymentsOf(order)?.captures?.[0];
}

export function isCaptured(payment: PayPalOrderPayment): boolean {
  return ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(payment.status);
}

function holdsMoney(capture: PayPalOrderPayment): boolean {
  return ['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED'].includes(capture.status);
}

export function heldPaymentOf(order: PayPalOrder): PayPalOrderPayment | undefined {
  const capture = firstCaptureOf(order);
  if (capture) {
    return holdsMoney(capture) ? capture : undefined;
  }
  return paymentsOf(order)?.authorizations?.find((authorization) => authorization.status === 'PENDING');
}

export function assertOrderMatchesSession(order: PayPalOrder, data: Record<string, unknown>): void {
  const unit = order.purchase_units?.[0];
  const matches =
    unit?.amount?.value === requireString(data, 'amount') &&
    unit.amount.currency_code === requireString(data, 'currency_code') &&
    unit.custom_id === requireString(data, 'session_id');
  if (!matches) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `PayPal order ${order.id} does not match the payment session, refusing to authorize`,
    );
  }
}

export function awaitsPayment(order: PayPalOrder): boolean {
  return ['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED'].includes(order.status);
}

export function authorizeResultOf(
  order: PayPalOrder,
  data: Record<string, unknown>,
): AuthorizePaymentOutput | undefined {
  const authorization = authorizationOf(order);
  const capture = firstCaptureOf(order);
  if (!authorization && !capture) {
    return undefined;
  }
  return { status: settledStatusOf(capture?.status ?? authorization?.status ?? ''), data: paymentDataOf(order, data) };
}

// The payment data the plugin keeps, brought up to date with the live PayPal order
export function paymentDataOf(order: PayPalOrder, data: Record<string, unknown>): Record<string, unknown> {
  const capture = firstCaptureOf(order);
  return {
    ...sessionDataOf(data, {
      status: order.status,
      authorization_id: authorizationOf(order)?.id ?? null,
      capture_id: capture && isCaptured(capture) ? capture.id : null,
    }),
    ...receivableFeesOf(capture),
  };
}

function settledStatusOf(paymentStatus: string): AuthorizePaymentOutput['status'] {
  switch (paymentStatus) {
    case 'COMPLETED':
    case 'PARTIALLY_REFUNDED':
    case 'REFUNDED':
      return 'captured';
    case 'CREATED':
      return 'authorized';
    case 'VOIDED':
      return 'canceled';
    case 'DECLINED':
    case 'DENIED':
    case 'FAILED':
      return 'error';
    // PENDING, and an authorization CAPTURED/PARTIALLY_CAPTURED without a listed capture: never claim money
    default:
      return 'pending';
  }
}

export function paymentStatusOf(order: PayPalOrder): PaymentSessionStatus {
  if (order.status === 'PAYER_ACTION_REQUIRED') {
    return 'requires_more';
  }
  if (order.status === 'VOIDED') {
    return 'canceled';
  }
  const capture = firstCaptureOf(order);
  if (capture) {
    return settledStatusOf(capture.status);
  }
  const live = capturableAuthorizationOf(order);
  if (live) {
    return isExpired(live) ? 'canceled' : 'authorized';
  }
  const latest = newestOf(paymentsOf(order)?.authorizations ?? []);
  return latest ? settledStatusOf(latest.status) : 'pending';
}
