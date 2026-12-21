import { MedusaError } from '@medusajs/framework/utils';

import { retainedFeesOf } from './fees';
import { bookedRefundValuesOf, refundIdsOf } from './refunds';
import type { Intent } from './types';

type Field =
  | 'session_id'
  | 'paypal_order_id'
  | 'intent'
  | 'currency_code'
  | 'amount'
  | 'status'
  | 'authorization_id'
  | 'capture_id'
  | 'funding_source'
  | 'approve_url';

const ORDER_STATUSES_BEFORE_PAYMENT = new Set(['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED']);

// The provider marks a session (payment_requested_at) before its first money request and never clears the mark;
// v0.3.0 cleared it with null, so the key itself counts. An unmarked session whose PayPal order is still before
// payment can hold no money
export function hasAskedForMoney(data: Record<string, unknown> | null | undefined): boolean {
  return Object.hasOwn(data ?? {}, 'payment_requested_at');
}

export function mayHoldMoney(data: Record<string, unknown> | null | undefined): boolean {
  return hasAskedForMoney(data) || !ORDER_STATUSES_BEFORE_PAYMENT.has(String(data?.['status']));
}

export function optionalString(data: Record<string, unknown> | undefined, field: Field): string | undefined {
  const value = data?.[field];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function requireString(data: Record<string, unknown> | undefined, field: Field): string {
  const value = optionalString(data, field);
  if (value === undefined) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal payment data is missing "${field}"`);
  }
  return value;
}

export function requireIntent(data: Record<string, unknown> | undefined): Intent {
  const value = requireString(data, 'intent');
  if (value !== 'AUTHORIZE' && value !== 'CAPTURE') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal payment data has invalid "intent"`);
  }
  return value;
}

export function sessionDataOf(
  data: Record<string, unknown> | undefined,
  changes: Partial<Record<Field, string | null | undefined>> = {},
): Record<string, unknown> {
  const pick = (field: Field) => optionalString(data, field) ?? null;
  const refundIds = refundIdsOf(data);
  const bookedValues = bookedRefundValuesOf(data);
  const fundingSource = optionalString(data, 'funding_source');
  const disableFunding = data?.['disable_funding'];
  const approveUrl = optionalString(data, 'approve_url');
  return {
    ...(refundIds.length > 0 && { paypal_refund_ids: refundIds }),
    ...(Object.keys(bookedValues).length > 0 && { paypal_refund_booked_values: bookedValues }),
    ...retainedFeesOf(data),
    ...(fundingSource && { funding_source: fundingSource }),
    session_id: pick('session_id'),
    paypal_order_id: pick('paypal_order_id'),
    intent: pick('intent'),
    currency_code: pick('currency_code'),
    amount: pick('amount'),
    status: pick('status'),
    authorization_id: pick('authorization_id'),
    capture_id: pick('capture_id'),
    // The storefront reads it to hide PayPal buttons; it may reload the session after any of the provider's calls
    ...(Array.isArray(disableFunding) && { disable_funding: disableFunding }),
    ...(approveUrl && { approve_url: approveUrl }),
    ...changes,
  };
}
