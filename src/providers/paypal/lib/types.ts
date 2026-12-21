import { z } from '@medusajs/framework/zod';

import { listed, readable } from './answer';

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

export const PayPalAmount = readable(z.object({ currency_code: z.unknown(), value: z.unknown() })).nullish();

export const PayPalOrderPayment = z.object({
  id: z.unknown(),
  status: z.unknown(),
  create_time: z.unknown(),
  expiration_time: z.unknown(),
  seller_receivable_breakdown: z.unknown(),
});
export type PayPalOrderPayment = z.output<typeof PayPalOrderPayment>;

export function orderFieldsOf<A extends z.ZodType, C extends z.ZodType, U extends z.ZodRawShape>(
  authorization: A,
  capture: C,
  unit: U,
) {
  const payments = readable(z.object({ authorizations: listed(authorization), captures: listed(capture) })).nullish();
  return z.object({ purchase_units: listed(readable(z.object({ ...unit, payments }))) });
}

export const PayPalLink = readable(z.object({ href: z.unknown(), rel: z.unknown() }));

export const PayPalUnit = {
  custom_id: z.unknown(),
  amount: PayPalAmount,
  items: readable(z.object({ length: z.unknown() })).nullish(),
};

export const PayPalOrder = orderFieldsOf(readable(PayPalOrderPayment), readable(PayPalOrderPayment), PayPalUnit).extend(
  {
    id: z.unknown(),
    status: z.unknown(),
    links: z.array(PayPalLink.nullish()).nullish(),
  },
);
export type PayPalOrder = z.output<typeof PayPalOrder>;

export type Intent = 'AUTHORIZE' | 'CAPTURE';
