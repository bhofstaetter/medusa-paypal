export type PayPalEnvironment = 'sandbox' | 'production';

// The provider options in medusa-config.ts, as validatePayPalOptions accepts them
export type PayPalOptions = {
  client_id: string;
  client_secret: string;
  webhook_id: string;
  environment?: PayPalEnvironment;
  auto_capture?: boolean;
  retrieve_fields?: string[];
  brand_name?: string;
  soft_descriptor?: string;
  disable_funding?: string[];
  return_url?: string;
  cancel_url?: string;
};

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

export type PayPalOrder = {
  id: string;
  status: string;
  purchase_units?: PayPalPurchaseUnit[];
  links?: { href: string; rel: string }[];
};

export type Intent = 'AUTHORIZE' | 'CAPTURE';
