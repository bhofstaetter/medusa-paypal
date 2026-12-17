type PayPalMoney = { currency_code: string; value: string };

type PayPalAuthorization = { id: string; status: string; create_time?: string; expiration_time?: string };

type PayPalCapture = { id: string; status: string; amount?: PayPalMoney; create_time?: string };

export type PayPalRefund = { id: string; status?: string; amount?: PayPalMoney; custom_id?: string };

export type PayPalOrderState = {
  id: string;
  status: string;
  purchase_units?: {
    payments?: { authorizations?: PayPalAuthorization[]; captures?: PayPalCapture[]; refunds?: PayPalRefund[] };
  }[];
};

type MedusaPaymentState = {
  id: string;
  created_at: Date;
  currency_code: string;
  captured_at: Date | null;
  canceled_at: Date | null;
  capture_rows: { id: string; created_at: Date | null }[];
  refunded_amount: number;
  refund_keys: string[];
};

export type SessionState = {
  id: string;
  created_at: Date;
  paypal_order_id: string | null;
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
  transaction_amount?: PayPalMoney;
  transaction_status?: string;
  custom_field?: string;
};

export type KnownSession = { created_at: Date; order_id: string | null };

export type TransactionFinding =
  | { kind: 'authorization-without-session'; customField: string; transaction: TransactionInfo }
  | {
      kind: 'capture-without-order' | 'payment-pending-without-order';
      customField: string;
      transaction: TransactionInfo;
    };
