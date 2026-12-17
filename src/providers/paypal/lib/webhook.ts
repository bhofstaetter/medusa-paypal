import type { WebhookActionResult } from '@medusajs/framework/types';
import { BigNumber, PaymentActions } from '@medusajs/framework/utils';

import type { PayPalAlert } from './alerts';
import type { PayPalAmount } from './types';

type Resource = {
  id?: string;
  dispute_id?: string;
  custom_id?: string;
  amount?: Partial<PayPalAmount>;
  dispute_amount?: Partial<PayPalAmount>;
  disputed_transactions?: { seller_transaction_id?: string }[];
};

export type WebhookEvent = {
  id?: string;
  event_type?: string;
  resource?: Resource & {
    purchase_units?: Resource[];
    supplementary_data?: { related_ids?: { order_id?: string } };
  };
};

export function orderIdOf(event: WebhookEvent): string | undefined {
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
  const approvedOrderId = event.event_type === 'CHECKOUT.ORDER.APPROVED' ? (orderId ?? resource?.id) : undefined;
  const reference = holdsMoney ? orderId : approvedOrderId;
  if (!reference) {
    return undefined;
  }
  return {
    kind: holdsMoney ? 'money-for-deleted-session' : 'approval-for-deleted-session',
    reference,
    ids: { session_id: sessionId, resource_id: resource?.id ?? event.id },
    amount: resource?.amount ?? resource?.purchase_units?.[0]?.amount,
  };
}

export function webhookAlertLogOf(event: WebhookEvent): string {
  const { resource } = event;
  return `[paypal] ALERT webhook ${JSON.stringify({
    event_type: event.event_type,
    resource_id: resource?.id ?? resource?.dispute_id,
    custom_id: resource?.custom_id,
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

export function unsignedWebhookLogOf(event: WebhookEvent): string {
  return `[paypal] Webhook dropped: no PayPal signature headers; if PayPal sent it, check that the reverse proxy forwards the paypal-* headers ${loggedEventOf(event)}`;
}

export function webhookAlertOf(event: WebhookEvent): PayPalAlert {
  const { resource } = event;
  return {
    kind: event.event_type ?? '',
    reference: resource?.id ?? event.id ?? '',
    ids: {
      resource_id: resource?.id ?? resource?.dispute_id,
      custom_id: resource?.custom_id,
      capture_id: resource?.disputed_transactions?.[0]?.seller_transaction_id,
    },
    amount: resource?.amount ?? resource?.dispute_amount,
  };
}

export function webhookActionResultOf(event: WebhookEvent): WebhookActionResult {
  const action = ACTIONS.get(event.event_type ?? '');
  const source = event.event_type === 'CHECKOUT.ORDER.APPROVED' ? event.resource?.purchase_units?.[0] : event.resource;
  const sessionId = source?.custom_id;
  const value = source?.amount?.value;
  if (!action || !sessionId || !value) {
    return { action: PaymentActions.NOT_SUPPORTED };
  }
  return { action, data: { session_id: sessionId, amount: new BigNumber(value) } };
}
