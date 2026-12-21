import { MathBN } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { formatAmount } from './amount';

const Decimal = z.string().regex(/^\d+(\.\d+)?$/);
const Text = z.string().nullish();

const CheckoutDetails = z.object({
  shipping_address: z
    .object({
      first_name: Text,
      last_name: Text,
      address_1: Text,
      address_2: Text,
      city: Text,
      province: Text,
      postal_code: Text,
      country_code: Text,
    })
    .nullish(),
  items: z.array(z.object({ title: z.string(), quantity: z.number().int().positive(), unit_price: Decimal })),
  totals: z
    .object({
      item_subtotal: Decimal,
      shipping_subtotal: Decimal,
      tax_total: Decimal.optional(),
      discount_subtotal: Decimal,
    })
    .nullish(),
});

type CheckoutDetails = z.infer<typeof CheckoutDetails>;

export type PayPalSessionData = { paypal_checkout: z.input<typeof CheckoutDetails> };

const MAX_ITEM_NAME = 127;
const MAX_QUANTITY_DIGITS = 10;
const MAX_FULL_NAME = 300;
const MAX_ADDRESS_LINE = 300;
const MAX_CITY = 120;
const MAX_PROVINCE = 300;
const MAX_POSTAL_CODE = 60;
const COUNTRIES_NEEDING_PROVINCE = new Set(['AR', 'BR', 'CN', 'CA', 'IN', 'ID', 'JP', 'MX', 'TH', 'US']);

export function checkoutDetailsOf(
  data: Partial<Record<keyof PayPalSessionData, unknown>> | undefined,
): CheckoutDetails | undefined {
  const parsed = CheckoutDetails.safeParse(data?.paypal_checkout);
  return parsed.success ? parsed.data : undefined;
}

const clean = (value: string | null | undefined) => value?.trim() ?? '';

// PayPal counts UTF-16 code units and replaces the end of a longer item name with "..."
const truncateUtf16 = (value: string, max: number) => value.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');

export function shippingOf(details: CheckoutDetails) {
  const address = details.shipping_address;
  if (!address) {
    return undefined;
  }
  const fullName = [clean(address.first_name), clean(address.last_name)].filter(Boolean).join(' ');
  const countryCode = clean(address.country_code).toUpperCase();
  const fields = {
    address_line_1: clean(address.address_1),
    address_line_2: clean(address.address_2),
    admin_area_2: clean(address.city),
    admin_area_1: clean(address.province),
    postal_code: clean(address.postal_code),
  };
  const withinLimits = isWithinPayPalLimits(fullName, fields);
  const complete = isCompleteAddress(fullName, countryCode, fields);
  if (!complete || !withinLimits) {
    return undefined;
  }
  return {
    name: { full_name: fullName },
    address: {
      address_line_1: fields.address_line_1,
      ...(fields.address_line_2 && { address_line_2: fields.address_line_2 }),
      admin_area_2: fields.admin_area_2,
      ...(fields.admin_area_1 && { admin_area_1: fields.admin_area_1 }),
      postal_code: fields.postal_code,
      country_code: countryCode,
    },
  };
}

type AddressFields = Record<
  'address_line_1' | 'address_line_2' | 'admin_area_2' | 'admin_area_1' | 'postal_code',
  string
>;

function isWithinPayPalLimits(fullName: string, fields: AddressFields): boolean {
  return (
    fullName.length <= MAX_FULL_NAME &&
    fields.address_line_1.length <= MAX_ADDRESS_LINE &&
    fields.address_line_2.length <= MAX_ADDRESS_LINE &&
    fields.admin_area_2.length <= MAX_CITY &&
    fields.admin_area_1.length <= MAX_PROVINCE &&
    fields.postal_code.length <= MAX_POSTAL_CODE
  );
}

function isCompleteAddress(fullName: string, countryCode: string, fields: AddressFields): boolean {
  return (
    fullName !== '' &&
    fields.address_line_1 !== '' &&
    fields.admin_area_2 !== '' &&
    fields.postal_code !== '' &&
    /^[A-Z]{2}$/.test(countryCode) &&
    (fields.admin_area_1 !== '' || !COUNTRIES_NEEDING_PROVINCE.has(countryCode))
  );
}

export function orderLinesOf(details: CheckoutDetails, currencyCode: string, orderAmount: string) {
  const { items, totals } = details;
  if (!totals) {
    return undefined;
  }
  const money = (value: string) => ({ currency_code: currencyCode, value: formatAmount(value, currencyCode) });
  const lines = items.map((item) => ({
    name: truncateUtf16(item.title.trim(), MAX_ITEM_NAME),
    quantity: String(item.quantity),
    unit_amount: money(item.unit_price),
  }));
  const breakdown = {
    item_total: money(totals.item_subtotal),
    shipping: money(totals.shipping_subtotal),
    ...(totals.tax_total !== undefined && { tax_total: money(totals.tax_total) }),
    discount: money(totals.discount_subtotal),
  };
  const lineSum = MathBN.sum(0, ...lines.map((line) => MathBN.mult(line.unit_amount.value, line.quantity)));
  const parts = MathBN.sub(
    MathBN.sum(0, breakdown.item_total.value, breakdown.tax_total?.value ?? 0, breakdown.shipping.value),
    breakdown.discount.value,
  );
  const addsUp =
    lines.length > 0 &&
    lines.every((line) => line.name !== '' && line.quantity.length <= MAX_QUANTITY_DIGITS) &&
    MathBN.eq(lineSum, breakdown.item_total.value) &&
    MathBN.eq(parts, orderAmount);
  return addsUp ? { items: lines, breakdown } : undefined;
}
