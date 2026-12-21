import type { IBigNumber, WebhookActionResult } from '@medusajs/framework/types';
import { BigNumber, PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { PayPalAlert } from './alerts';
import { isMedusaRefund } from './refunds';
import { PayPalAmount, PayPalLinks } from './types';

const text = z.string().optional();

const Resource = z.looseObject({
  id: text,
  dispute_id: text,
  custom_id: text,
  amount: PayPalAmount.partial().optional(),
  // Legacy dispute events (RISK.DISPUTE.CREATED) write currency instead of currency_code
  dispute_amount: PayPalAmount.partial().extend({ currency: text }).optional(),
  // a dispute names the session only in custom of its disputed transaction
  disputed_transactions: z.array(z.looseObject({ seller_transaction_id: text, custom: text })).optional(),
  status: text,
  links: z.array(PayPalLinks.element.partial()).optional(),
  // Legacy (v1) refund events name the refunded capture as sale_id instead of a link up
  sale_id: text,
});
type Resource = z.output<typeof Resource>;

export const WebhookEvent = z.looseObject({
  id: text,
  event_type: text,
  resource: Resource.extend({
    purchase_units: z.array(Resource).optional(),
    supplementary_data: z.looseObject({ related_ids: z.looseObject({ order_id: text }).optional() }).optional(),
  }).optional(),
});
export type WebhookEvent = z.output<typeof WebhookEvent>;

// Medusa's BigNumber declares raw as a getter, which exactOptionalPropertyTypes does not accept as IBigNumber's raw
const MedusaAmount = z.custom<IBigNumber>((amount) => amount instanceof BigNumber);

export function orderIdOfEvent(event: WebhookEvent): string | undefined {
  const { resource } = event;
  return event.event_type === 'CHECKOUT.ORDER.APPROVED'
    ? resource?.id
    : resource?.supplementary_data?.related_ids?.order_id;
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
  const { resource } = event;
  if (!RECONCILED_EVENTS.has(event.event_type ?? '') || !resource) {
    return undefined;
  }
  // Medusa books its own completed refunds; reading the order then would race that booking
  if (event.event_type === 'PAYMENT.CAPTURE.REFUNDED' && resource.status === 'COMPLETED' && isMedusaRefund(resource)) {
    return undefined;
  }
  const paypalIds = paypalIdsOf(resource);
  return {
    session_ids: resource.custom_id && !isMedusaRefund(resource) ? [resource.custom_id] : [],
    paypal_ids: paypalIds,
  };
}

function paypalIdsOf(resource: NonNullable<WebhookEvent['resource']>): string[] {
  // A refund names its capture only by the link up
  const upId = resource.links
    ?.find(({ rel }) => rel === 'up')
    ?.href?.split('/')
    .pop();
  const ids = [resource.id, upId ?? resource.sale_id, resource.supplementary_data?.related_ids?.order_id];
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}

export function requiresManualAction(event: WebhookEvent): boolean {
  const type = event.event_type ?? '';
  return MANUAL_EVENTS.has(type) || type.startsWith('CUSTOMER.DISPUTE.');
}

export function deletedSessionAlertOf(
  event: WebhookEvent,
  sessionId: string,
  orderId: string | undefined,
  holdsMoney: boolean,
): PayPalAlert | undefined {
  const { resource } = event;
  const reference = holdsMoney ? orderId : approvedOrderIdOf(event, orderId);
  if (!reference) {
    return undefined;
  }
  return {
    kind: holdsMoney ? 'money-for-deleted-session' : 'approval-for-deleted-session',
    reference,
    ids: { session_id: sessionId, resource_id: resource?.id ?? event.id },
    amount: orderAmountOf(resource),
  };
}

function orderAmountOf(resource: WebhookEvent['resource']): Resource['amount'] {
  return resource?.amount ?? resource?.purchase_units?.[0]?.amount;
}

function approvedOrderIdOf(event: WebhookEvent, orderId: string | undefined): string | undefined {
  return event.event_type === 'CHECKOUT.ORDER.APPROVED' ? (orderId ?? event.resource?.id) : undefined;
}

export function webhookAlertLogOf(event: WebhookEvent): string {
  const { resource } = event;
  return `[paypal] ALERT webhook ${JSON.stringify({
    event_type: event.event_type,
    resource_id: resource?.id ?? resource?.dispute_id,
    custom_id: resource?.custom_id ?? resource?.disputed_transactions?.[0]?.custom,
    amount: resource?.amount,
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

export function webhookAlertOf(event: WebhookEvent): PayPalAlert {
  const { resource } = event;
  return {
    kind: event.event_type ?? '',
    reference: resource?.id ?? event.id ?? '',
    ids: alertIdsOf(resource),
    amount: resource?.amount ?? disputeAmountOf(resource?.dispute_amount),
  };
}

function alertIdsOf(resource: WebhookEvent['resource']): PayPalAlert['ids'] {
  const transaction = resource?.disputed_transactions?.[0];
  return {
    resource_id: resource?.id ?? resource?.dispute_id,
    custom_id: resource?.custom_id ?? transaction?.custom,
    capture_id: transaction?.seller_transaction_id,
  };
}

function disputeAmountOf(amount: Resource['dispute_amount']): Resource['amount'] {
  if (!amount) {
    return undefined;
  }
  const { currency, ...rest } = amount;
  return currency === undefined ? rest : { currency_code: currency, ...rest };
}

export function webhookActionResultOf(event: WebhookEvent): WebhookActionResult {
  const action = ACTIONS.get(event.event_type ?? '');
  const source = sessionResourceOf(event);
  const sessionId = source?.custom_id;
  const value = source?.amount?.value;
  if (!action || !sessionId || !value) {
    return { action: PaymentActions.NOT_SUPPORTED };
  }
  return { action, data: { session_id: sessionId, amount: MedusaAmount.parse(new BigNumber(value)) } };
}

function sessionResourceOf(event: WebhookEvent): Resource | undefined {
  return event.event_type === 'CHECKOUT.ORDER.APPROVED' ? event.resource?.purchase_units?.[0] : event.resource;
}
