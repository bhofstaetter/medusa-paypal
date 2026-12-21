import { z } from '@medusajs/framework/zod';

import { PayPalAmount, listed, readable } from '../../../providers/paypal/client';

const Field = z.unknown().optional();

const PayPalAuthorization = z.object({
  id: Field,
  status: Field,
  create_time: Field,
  expiration_time: Field,
});
const PayPalCapture = z.object({
  id: Field,
  status: Field,
  status_details: readable(z.object({ reason: Field })).nullish(),
  amount: PayPalAmount,
  create_time: Field,
});
const PayPalRefund = z.object({ id: Field, status: Field, amount: PayPalAmount, custom_id: Field });
export type PayPalRefund = z.output<typeof PayPalRefund>;

const PayPalPayments = z.object({
  authorizations: listed(readable(PayPalAuthorization)),
  captures: listed(readable(PayPalCapture)),
  refunds: listed(readable(PayPalRefund)),
});

export const PayPalOrderState = readable(
  z.object({
    status: Field,
    purchase_units: listed(readable(z.object({ payments: readable(PayPalPayments).nullish() }))),
  }),
);
export type PayPalOrderState = z.output<typeof PayPalOrderState>;

type MedusaPaymentState = {
  id: string;
  created_at: Date;
  currency_code: string;
  captured_at: Date | null;
  canceled_at: Date | null;
  capture_rows: { id: string; created_at: Date | null }[];
  refunded_amount: number;
  latest_pending_refund_at: Date | null;
  refund_keys: string[];
  refund_ids: string[];
};

export type SessionState = {
  id: string;
  created_at: Date;
  paypal_order_id: string | null;
  payment_collection_id: string;
  paypal_ids: string[];
  order_id: string | null;
  order_canceled: boolean;
  order_status: string | null;
  order_canceled_at: Date | null;
  order_capture_ids: string[];
  payment_link: boolean;
  payment: MedusaPaymentState | null;
};

export type FindingKind =
  | 'authorization-without-order'
  | 'capture-without-order'
  | 'payment-pending-without-order'
  | 'payment-not-recorded'
  | 'canceled-order-not-refunded'
  | 'capture-missing-at-paypal'
  | 'capture-not-recorded'
  | 'capture-without-order-transaction'
  | 'refund-not-recorded'
  | 'refund-missing-at-paypal'
  | 'authorization-lost-at-paypal'
  | 'authorization-lost-at-paypal-payment-link'
  | 'capture-after-cancel'
  | 'canceled-order-authorization-open'
  | 'authorization-uncaptured'
  | 'authorization-uncaptured-payment-link'
  | 'authorization-expiring'
  | 'authorization-expiring-payment-link';

export const TransactionInfo = readable(
  z.object({
    transaction_id: Field,
    paypal_reference_id: Field,
    transaction_event_code: Field,
    transaction_initiation_date: Field,
    transaction_updated_date: Field,
    transaction_amount: PayPalAmount,
    transaction_status: Field,
    custom_field: Field,
  }),
);
export type TransactionInfo = z.output<typeof TransactionInfo>;

export type TransactionFinding = {
  kind: 'authorization-without-session' | 'capture-without-session';
  customField: unknown;
  transaction: TransactionInfo;
};

export const SearchPage = readable(
  z.object({
    transaction_details: listed(readable(z.object({ transaction_info: TransactionInfo.nullish() }))),
    total_pages: z.unknown(),
  }),
).nullish();
export const AuthorizationStatus = readable(z.object({ status: z.unknown() }));

export const Webhook = readable(
  z.object({ url: z.unknown(), event_types: listed(readable(z.object({ name: z.unknown() }))) }),
).nullish();
