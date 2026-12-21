import { z } from '@medusajs/framework/zod';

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

export const PayPalAmount = z.looseObject({ currency_code: z.string(), value: z.string() });
export type PayPalAmount = z.output<typeof PayPalAmount>;

export const PayPalOrderPayment = z.looseObject({
  id: z.string(),
  status: z.string(),
  create_time: z.string().optional(),
  expiration_time: z.string().optional(),
  seller_receivable_breakdown: z.unknown().optional(),
});
export type PayPalOrderPayment = z.output<typeof PayPalOrderPayment>;

export function orderSchemaOf<A extends z.ZodType, C extends z.ZodType, U extends z.ZodRawShape>(
  authorization: A,
  capture: C,
  unit: U,
) {
  const payments = z.looseObject({
    authorizations: z.array(authorization).optional(),
    captures: z.array(capture).optional(),
  });
  return z.looseObject({
    purchase_units: z.array(z.looseObject({ ...unit, payments: payments.optional() })).optional(),
  });
}

export const PayPalLinks = z.array(z.looseObject({ href: z.string(), rel: z.string() }));

export const PayPalUnit = {
  custom_id: z.string().optional(),
  amount: PayPalAmount.optional(),
  items: z.array(z.unknown()).optional(),
};

export const PayPalOrder = orderSchemaOf(PayPalOrderPayment, PayPalOrderPayment, PayPalUnit).extend({
  id: z.string(),
  status: z.string(),
  links: PayPalLinks.optional(),
});
export type PayPalOrder = z.output<typeof PayPalOrder>;

export type Intent = 'AUTHORIZE' | 'CAPTURE';
