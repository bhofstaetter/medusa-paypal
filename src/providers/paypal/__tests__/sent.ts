import { z } from '@medusajs/framework/zod';
import { expect } from 'vitest';

import type { Call } from '../_testing';
import type { orderLinesOf, shippingOf } from '../lib/checkout-details';
import type { PayPalAmount, PayPalUnit } from '../lib/types';

type SentTexts<Fields> = Partial<Record<keyof Fields, string>>;
type Item = NonNullable<ReturnType<typeof orderLinesOf>>['items'][number];
type Shipping = NonNullable<ReturnType<typeof shippingOf>>;

export const notStringMatching = (pattern: RegExp | string): unknown => expect.not.stringMatching(pattern);

export const bodyOf = (call: Call | undefined): unknown => JSON.parse(call?.body ?? '');

const text = z.string().exactOptional();
const sentAmount = z.looseObject({
  currency_code: text,
  value: text,
  breakdown: z.looseObject({ item_total: z.unknown() }).exactOptional(),
}) satisfies z.ZodType<SentTexts<NonNullable<z.output<typeof PayPalAmount>>>>;
const sentItem = z.looseObject({ name: text, quantity: text }) satisfies z.ZodType<Partial<Item>>;
const sentName = z.looseObject({ full_name: z.string() }) satisfies z.ZodType<Shipping['name']>;
const sentAddress = z.looseObject({ country_code: text, admin_area_1: text }) satisfies z.ZodType<
  Partial<Shipping['address']>
>;
const sentUnit = z.looseObject({
  custom_id: text,
  amount: sentAmount.optional(),
  items: z.array(sentItem).optional(),
  shipping: z.looseObject({ name: sentName.optional(), address: sentAddress.optional() }).optional(),
}) satisfies z.ZodType<SentTexts<Pick<typeof PayPalUnit, 'custom_id'>>>;
const sentOrderSchema = z.looseObject({
  intent: text,
  payment_source: z
    .looseObject({
      paypal: z.looseObject({ experience_context: z.looseObject({ shipping_preference: text }) }),
    })
    .optional(),
  purchase_units: z.tuple([sentUnit], sentUnit),
});

export const sentField = (call: Call | undefined, field: string): unknown =>
  z.record(z.string(), z.unknown()).parse(bodyOf(call))[field];

export const sentOrderBodyOf = (call: Call | undefined) => sentOrderSchema.parse(bodyOf(call));
