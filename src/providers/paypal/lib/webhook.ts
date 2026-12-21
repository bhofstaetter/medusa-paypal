import type { BigNumberRawValue, IBigNumber, WebhookActionResult } from '@medusajs/framework/types';
import { BigNumber, MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { WebhookAlert } from './alerts';
import { isMedusaRefund } from './refunds';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const WebhookEvent = z.preprocess(
  (value) => (isRecord(value) || value === null || value === undefined ? value : {}),
  z.looseObject({ event_type: z.string().nullish() }),
);
export type WebhookEvent = z.output<typeof WebhookEvent>;

function optionalChainOf(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    current = current === null || current === undefined ? undefined : Reflect.get(new Object(current), key);
  }
  return current;
}

const field = (event: WebhookEvent, ...path: (string | number)[]) => optionalChainOf(event['resource'], ...path);

const isRawAmount = (value: unknown): value is BigNumberRawValue =>
  isRecord(value) && (typeof value['value'] === 'string' || typeof value['value'] === 'number');

function bigNumberInputOf(value: unknown): string | number | BigNumberRawValue {
  if (typeof value === 'string' || typeof value === 'number' || isRawAmount(value)) {
    return value;
  }
  throw new MedusaError(MedusaError.Types.INVALID_DATA, `Invalid BigNumber value: ${JSON.stringify(value)}`);
}

function textOrNoneOf(name: string, value: unknown): string | undefined {
  if (typeof value === 'string' || value === null || value === undefined) {
    return value ?? undefined;
  }
  throw new MedusaError(MedusaError.Types.INVALID_DATA, `${name} is no text`);
}

export function idTextOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
}

const BigNumberAsIBigNumber = z.custom<IBigNumber>((amount) => amount instanceof BigNumber);

export function orderIdOfEvent(event: WebhookEvent): unknown {
  return event.event_type === 'CHECKOUT.ORDER.APPROVED'
    ? field(event, 'id')
    : field(event, 'supplementary_data', 'related_ids', 'order_id');
}

const ACTIONS = new Map<string, PaymentActions>([
  ['CHECKOUT.ORDER.APPROVED', PaymentActions.AUTHORIZED],
  ['PAYMENT.AUTHORIZATION.CREATED', PaymentActions.AUTHORIZED],
  ['PAYMENT.CAPTURE.COMPLETED', PaymentActions.SUCCESSFUL],
  ['PAYMENT.AUTHORIZATION.VOIDED', PaymentActions.CANCELED],
]);

const MANUAL_EVENTS = new Set([
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.PENDING',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.REFUND.PENDING',
  'PAYMENT.REFUND.FAILED',
  'RISK.DISPUTE.CREATED',
]);

export const PAYPAL_RECONCILE_EVENT = 'paypal.reconcile-session';

// Payment session ids and PayPal ids (order, authorization, capture) that name the session to reconcile
export type ReconcileRequest = { session_ids: string[]; paypal_ids: string[] };

// Changes Medusa does not book from a webhook; reconciling the session at once books or reports them
const RECONCILED_EVENTS = new Set([
  'PAYMENT.AUTHORIZATION.VOIDED',
  'PAYMENT.CAPTURE.REFUNDED',
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.REFUND.FAILED',
]);

export function reconcileRequestOf(event: WebhookEvent): ReconcileRequest | undefined {
  const resource = event['resource'];
  if (!RECONCILED_EVENTS.has(event.event_type ?? '') || !resource) {
    return undefined;
  }
  const customId = field(event, 'custom_id');
  // Medusa books its own completed refunds; reading the order then would race that booking
  if (
    event.event_type === 'PAYMENT.CAPTURE.REFUNDED' &&
    field(event, 'status') === 'COMPLETED' &&
    isMedusaRefund({ custom_id: textOrNoneOf('custom_id', customId) })
  ) {
    return undefined;
  }
  const paypalIds = paypalIdsOf(event);
  const sessionId = customId ? textOrNoneOf('custom_id', customId) : undefined;
  return {
    session_ids: sessionId && !isMedusaRefund({ custom_id: sessionId }) ? [sessionId] : [],
    paypal_ids: paypalIds,
  };
}

// A refund names its capture only by the link up
function upIdOf(event: WebhookEvent): string | undefined {
  const links = field(event, 'links');
  if (links === null || links === undefined) {
    return undefined;
  }
  if (!Array.isArray(links)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'links is no list');
  }
  const list: unknown[] = links;
  const up = list.find((link) => {
    if (link === null || link === undefined) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, 'link is no object');
    }
    return optionalChainOf(link, 'rel') === 'up';
  });
  if (up === undefined) {
    return undefined;
  }
  const href = optionalChainOf(up, 'href');
  if (typeof href !== 'string') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'href is no text');
  }
  return href.split('/').pop();
}

function paypalIdsOf(event: WebhookEvent): string[] {
  const ids = [
    field(event, 'id'),
    upIdOf(event) ?? field(event, 'sale_id'),
    field(event, 'supplementary_data', 'related_ids', 'order_id'),
  ];
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}

export function requiresManualAction(event: WebhookEvent): boolean {
  const type = event.event_type ?? '';
  return MANUAL_EVENTS.has(type) || type.startsWith('CUSTOMER.DISPUTE.');
}

export function deletedSessionAlertOf(
  event: WebhookEvent,
  sessionId: string,
  orderId: unknown,
  holdsMoney: boolean,
): WebhookAlert | undefined {
  const reference = holdsMoney ? orderId : approvedOrderIdOf(event, orderId);
  if (!reference) {
    return undefined;
  }
  return {
    kind: holdsMoney ? 'money-for-deleted-session' : 'approval-for-deleted-session',
    reference,
    ids: { session_id: sessionId, resource_id: field(event, 'id') ?? event['id'] },
    amount: field(event, 'amount') ?? field(event, 'purchase_units', 0, 'amount'),
  };
}

function approvedOrderIdOf(event: WebhookEvent, orderId: unknown): unknown {
  return event.event_type === 'CHECKOUT.ORDER.APPROVED' ? (orderId ?? field(event, 'id')) : undefined;
}

export function webhookAlertLogOf(event: WebhookEvent): string {
  return `[paypal] ALERT webhook ${JSON.stringify({
    event_type: event.event_type,
    resource_id: field(event, 'id') ?? field(event, 'dispute_id'),
    custom_id: field(event, 'custom_id') ?? field(event, 'disputed_transactions', 0, 'custom'),
    amount: field(event, 'amount'),
  })}`;
}

const MAX_LOGGED_FIELD = 64;

function loggedFieldOf(value: unknown): string {
  return typeof value === 'string' ? ` ${JSON.stringify(value.slice(0, MAX_LOGGED_FIELD))}` : '';
}

const loggedEventOf = ({ event_type, id }: WebhookEvent) => `(event${loggedFieldOf(event_type)}${loggedFieldOf(id)})`;

export function rejectedWebhookLogOf(event: WebhookEvent): string {
  return `[paypal] Webhook rejected: PayPal did not confirm the signature; check that PAYPAL_WEBHOOK_ID is the ID of this webhook in the PayPal app ${loggedEventOf(event)}`;
}

export function failedWebhookLogOf(event: WebhookEvent, reason: string): string {
  return `[paypal] Webhook processing failed: ${reason}; resend the event in PayPal ${loggedEventOf(event)}`;
}

export function retriedWebhookLogOf(event: WebhookEvent, reason: string): string {
  return `[paypal] Webhook processing failed: ${reason}; Medusa retries the event on its Redis event bus, without Redis or after the last attempt resend the event in PayPal ${loggedEventOf(event)}`;
}

export function unsignedWebhookLogOf(event: WebhookEvent): string {
  return `[paypal] Webhook dropped: no PayPal signature headers; if PayPal sent it, check that the reverse proxy forwards the paypal-* headers ${loggedEventOf(event)}`;
}

export function webhookAlertOf(event: WebhookEvent): WebhookAlert {
  return {
    kind: event.event_type ?? '',
    reference: field(event, 'id') ?? event['id'] ?? '',
    ids: {
      resource_id: field(event, 'id') ?? field(event, 'dispute_id'),
      custom_id: field(event, 'custom_id') ?? field(event, 'disputed_transactions', 0, 'custom'),
      capture_id: field(event, 'disputed_transactions', 0, 'seller_transaction_id'),
    },
    amount: field(event, 'amount') ?? disputeAmountOf(field(event, 'dispute_amount')),
  };
}

function disputeAmountOf(amount: unknown): Record<string, unknown> | undefined {
  if (!amount) {
    return undefined;
  }
  const entries: [string, unknown][] = Object.entries(new Object(amount));
  const currency = entries.find(([key]) => key === 'currency')?.[1];
  const rest = Object.fromEntries(entries.filter(([key]) => key !== 'currency'));
  return currency === undefined ? rest : { currency_code: currency, ...rest };
}

export function webhookActionResultOf(event: WebhookEvent): WebhookActionResult {
  const action = ACTIONS.get(event.event_type ?? '');
  const unit = event.event_type === 'CHECKOUT.ORDER.APPROVED' ? ['purchase_units', 0] : [];
  const sessionId = field(event, ...unit, 'custom_id');
  const value = field(event, ...unit, 'amount', 'value');
  if (!action || !sessionId || !value) {
    return { action: PaymentActions.NOT_SUPPORTED };
  }
  return {
    action,
    data: {
      session_id: idTextOf(sessionId),
      amount: BigNumberAsIBigNumber.parse(new BigNumber(bigNumberInputOf(value))),
    },
  };
}
