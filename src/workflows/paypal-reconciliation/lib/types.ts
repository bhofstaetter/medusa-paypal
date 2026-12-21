import { z } from '@medusajs/framework/zod';

type PayPalMoney = { currency_code: string; value: string };

type PayPalAuthorization = { id: string; status: string; create_time?: string; expiration_time?: string };

type PayPalCapture = {
  id: string;
  status: string;
  status_details?: { reason?: string };
  amount?: PayPalMoney;
  create_time?: string;
};

export type PayPalRefund = { id: string; status?: string; amount?: PayPalMoney; custom_id?: string };

export type PayPalOrderState = {
  status: string;
  purchase_units?: {
    payments?: { authorizations?: PayPalAuthorization[]; captures?: PayPalCapture[]; refunds?: PayPalRefund[] };
  }[];
};

const PayPalMoney = z.looseObject({ currency_code: z.string(), value: z.string() });

const PayPalPayments = z.looseObject({
  authorizations: z
    .array(
      z.looseObject({
        id: z.string(),
        status: z.string(),
        create_time: z.string().exactOptional(),
        expiration_time: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
  captures: z
    .array(
      z.looseObject({
        id: z.string(),
        status: z.string(),
        status_details: z.looseObject({ reason: z.string().exactOptional() }).exactOptional(),
        amount: PayPalMoney.exactOptional(),
        create_time: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
  refunds: z
    .array(
      z.looseObject({
        id: z.string(),
        status: z.string().exactOptional(),
        amount: PayPalMoney.exactOptional(),
        custom_id: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
});

export const PayPalOrderState = z.looseObject({
  status: z.string(),
  purchase_units: z.array(z.looseObject({ payments: PayPalPayments.exactOptional() })).exactOptional(),
}) satisfies z.ZodType<PayPalOrderState>;

type MedusaPaymentState = {
  id: string;
  created_at: Date;
  currency_code: string;
  captured_at: Date | null;
  canceled_at: Date | null;
  capture_rows: { id: string; created_at: Date | null }[];
  refunded_amount: number;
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

export type TransactionInfo = {
  transaction_id: string;
  paypal_reference_id?: string;
  transaction_event_code?: string;
  transaction_initiation_date?: string;
  transaction_updated_date?: string;
  transaction_amount?: PayPalMoney;
  transaction_status?: string;
  custom_field?: string;
};

export const TransactionInfo = z.looseObject({
  transaction_id: z.string(),
  paypal_reference_id: z.string().exactOptional(),
  transaction_event_code: z.string().exactOptional(),
  transaction_initiation_date: z.string().exactOptional(),
  transaction_updated_date: z.string().exactOptional(),
  transaction_amount: PayPalMoney.exactOptional(),
  transaction_status: z.string().exactOptional(),
  custom_field: z.string().exactOptional(),
}) satisfies z.ZodType<TransactionInfo>;

export type TransactionFinding = {
  kind: 'authorization-without-session' | 'capture-without-session';
  customField: string;
  transaction: TransactionInfo;
};

export const SearchPage = z.looseObject({
  transaction_details: z.array(z.looseObject({ transaction_info: TransactionInfo.nullish() })).nullish(),
  total_pages: z.union([z.number(), z.string()]).nullish(),
});
export const AuthorizationStatus = z.looseObject({ status: z.string().optional() });

export const Webhook = z.looseObject({
  url: z.unknown().optional(),
  event_types: z.array(z.custom<{ name?: unknown }>((entry) => entry !== null && entry !== undefined)).optional(),
});
