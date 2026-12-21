import type { AuthorizePaymentOutput, PaymentSessionStatus } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import type { z } from '@medusajs/framework/zod';

import { listOf, present } from './answer';
import { receivableFeesOf } from './fees';
import { requireString, sessionDataOf } from './session-data';
import type { PayPalOrder, PayPalOrderPayment, PayPalUnit, orderFieldsOf } from './types';

type OrderOf<A, C, U extends z.ZodRawShape = {}> = z.output<
  ReturnType<typeof orderFieldsOf<z.ZodType<A>, z.ZodType<C>, U>>
>;

type Id = Pick<PayPalOrderPayment, 'id'>;
type Status = Pick<PayPalOrderPayment, 'status'>;
type Created = Pick<PayPalOrderPayment, 'create_time'>;
type Expiring = Pick<PayPalOrderPayment, 'expiration_time'>;
type Fees = Pick<PayPalOrderPayment, 'seller_receivable_breakdown'>;
type OrderStatus = Pick<PayPalOrder, 'status'>;

function paymentsOf<A, C>(order: OrderOf<A, C>) {
  return order.purchase_units?.[0]?.payments;
}

export function authorizationOf<A>(order: OrderOf<A, unknown>) {
  return paymentsOf(order)?.authorizations?.[0];
}

const timeOf = (value: unknown) => Date.parse(String(value));

const createTimeOf = (authorization: Created) => timeOf(authorization.create_time) || 0;

const newestOf = <A extends Created>(authorizations: A[]) =>
  authorizations.reduce<A | undefined>(
    (newest, candidate) => (newest && createTimeOf(newest) > createTimeOf(candidate) ? newest : candidate),
    undefined,
  );

function authorizationsOf<A extends Status>(order: OrderOf<A, unknown>) {
  const authorizations = listOf(paymentsOf(order)?.authorizations);
  return authorizations.map((authorization) => present(authorization));
}

export function capturableAuthorizationOf<A extends Status & Created>(order: OrderOf<A, unknown>) {
  return newestOf(authorizationsOf(order).filter((authorization) => authorization.status === 'CREATED'));
}

const NO_LONGER_CAPTURABLE =
  'the payment can no longer be captured; for a checkout order cancel the order and let the customer order again, for a payment link do not cancel the order (that also refunds the paid main payment), abandon the link payment in the payment link widget on the order and create a new payment link (if that action is missing or refuses, e.g. after a failed or pending capture, check the payment in PayPal and settle it there; do not cancel the order)';

const reportedAs = (kind: string) =>
  `; the hourly reconciliation reports it as ${kind}, for a payment link as ${kind}-payment-link`;

function unusableAuthorizationOf(authorization: Id & Status): string {
  const { status } = authorization;
  const id = String(authorization.id);
  if (status === 'VOIDED') {
    return `authorization ${id} was voided at PayPal, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-lost-at-paypal')}`;
  }
  if (status === 'DENIED') {
    return `authorization ${id} was denied by PayPal, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-lost-at-paypal')}`;
  }
  return status === 'PENDING'
    ? `authorization ${id} is still PENDING at PayPal while PayPal reviews it; capture again once PayPal has approved it`
    : `authorization ${id} has status ${String(status)} at PayPal, ${NO_LONGER_CAPTURABLE}`;
}

export function noCapturableAuthorizationError(
  order: OrderOf<Id & Status & Created, unknown> & Pick<PayPalOrder, 'id'>,
): MedusaError {
  const latest = newestOf(authorizationsOf(order));
  const reason = latest ? unusableAuthorizationOf(latest) : `PayPal lists no authorization, ${NO_LONGER_CAPTURABLE}`;
  return new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `PayPal order ${String(order.id)} has no capturable authorization: ${reason}`,
  );
}

const HONOR_PERIOD_MS = 3 * 24 * 60 * 60 * 1000;

export function isPastHonorPeriod(authorization: Created): boolean {
  const createdAt = timeOf(authorization.create_time);
  return Date.now() - createdAt > HONOR_PERIOD_MS;
}

export function isExpired(authorization: Expiring): boolean {
  return timeOf(authorization.expiration_time) <= Date.now();
}

// 1 h margin after expiration_time against clock skew between PayPal and this server
const CLOCK_SKEW_MS = 60 * 60 * 1000;

export function holdsNoMoney(authorization: Status & Partial<Expiring>, now: Date = new Date()): boolean {
  const dead = authorization.status === 'VOIDED' || authorization.status === 'DENIED';
  const expiredAt = timeOf(authorization.expiration_time) + CLOCK_SKEW_MS;
  return dead || (authorization.status === 'CREATED' && expiredAt <= now.getTime());
}

export function holdsNoMoneyAnywhere(order: OrderOf<Status & Expiring, unknown>): boolean {
  const authorizations = authorizationsOf(order);
  return authorizations.length > 0 && authorizations.every((authorization) => holdsNoMoney(authorization));
}

export function expiredError(authorizationId: unknown): MedusaError {
  return new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `PayPal authorization ${String(authorizationId)} expired or voided, ${NO_LONGER_CAPTURABLE}${reportedAs('authorization-uncaptured')}`,
  );
}

export function firstCaptureOf<C>(order: OrderOf<unknown, C>) {
  return paymentsOf(order)?.captures?.[0];
}

const CAPTURED = new Set<unknown>(['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
const HOLDING_MONEY = new Set<unknown>(['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED']);

export function isCaptured(payment: Status): boolean {
  return CAPTURED.has(payment.status);
}

function holdsMoney(capture: Status): boolean {
  return HOLDING_MONEY.has(capture.status);
}

export function heldPaymentOf<A extends Status, C extends Status>(order: OrderOf<A, C>): A | C | undefined {
  const capture = firstCaptureOf(order);
  if (capture) {
    return holdsMoney(capture) ? capture : undefined;
  }
  const authorizations = listOf(paymentsOf(order)?.authorizations);
  return authorizations.find((authorization) => present(authorization).status === 'PENDING') ?? undefined;
}

type SessionOrder = Pick<PayPalOrder, 'id'> &
  OrderOf<unknown, unknown, Pick<typeof PayPalUnit, 'custom_id' | 'amount'>>;

export function assertOrderMatchesSession(order: SessionOrder, data: Record<string, unknown>): void {
  const unit = order.purchase_units?.[0];
  const matches =
    unit?.amount?.value === requireString(data, 'amount') &&
    unit.amount.currency_code === requireString(data, 'currency_code') &&
    unit.custom_id === requireString(data, 'session_id');
  if (!matches) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `PayPal order ${String(order.id)} does not match the payment session, refusing to authorize`,
    );
  }
}

const AWAITING_PAYMENT = new Set<unknown>(['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED']);

export function awaitsPayment(order: OrderStatus): boolean {
  return AWAITING_PAYMENT.has(order.status);
}

type OrderWithPayments = OrderOf<Id & Status, Id & Status & Fees> & OrderStatus;

export function authorizeResultOf(
  order: OrderWithPayments,
  data: Record<string, unknown>,
): AuthorizePaymentOutput | undefined {
  const authorization = authorizationOf(order);
  const capture = firstCaptureOf(order);
  if (!authorization && !capture) {
    return undefined;
  }
  return { status: settledStatusOf(capture?.status ?? authorization?.status), data: paymentDataOf(order, data) };
}

export function paymentDataOf(order: OrderWithPayments, data: Record<string, unknown>): Record<string, unknown> {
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

function settledStatusOf(paymentStatus: unknown): AuthorizePaymentOutput['status'] {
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

export function paymentStatusOf(
  order: OrderOf<Status & Created & Expiring, Status> & OrderStatus,
): PaymentSessionStatus {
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
  const latest = newestOf(authorizationsOf(order));
  return latest ? settledStatusOf(latest.status) : 'pending';
}
