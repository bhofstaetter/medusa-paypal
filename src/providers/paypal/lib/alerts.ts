export const PAYPAL_ALERT_EVENT = 'paypal.alert';

export type PayPalAlert = {
  kind: string;
  reference: string;
  ids: Record<string, string | null | undefined>;
  amount?: { currency_code?: string | undefined; value?: string | undefined } | null | undefined;
};

export type WebhookAlert = Pick<PayPalAlert, 'kind'> & { [Key in keyof Omit<PayPalAlert, 'kind'>]: unknown };
