export type PayPalEnvironment = 'sandbox' | 'production';

export type PayPalAmount = { currency_code: string; value: string };

export type PayPalOrderPayment = {
  id: string;
  status: string;
  create_time?: string;
  expiration_time?: string;
  seller_receivable_breakdown?: unknown;
};

type PayPalPurchaseUnit = {
  custom_id?: string;
  amount?: PayPalAmount;
  items?: unknown[];
  payments?: { authorizations?: PayPalOrderPayment[]; captures?: PayPalOrderPayment[] };
};

export type PayPalOrder = { id: string; status: string; purchase_units?: PayPalPurchaseUnit[] };

export type Intent = 'AUTHORIZE' | 'CAPTURE';
