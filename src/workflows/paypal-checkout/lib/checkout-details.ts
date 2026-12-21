import type { BigNumberInput, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { PayPalSessionData } from '../../../providers/paypal/client';
import { QueriedMoney } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from './provider';

const decimalOf = (value: BigNumberInput) => MathBN.convert(value).toFixed();

const CartOfCollection = z.object({
  shipping_address: z.record(z.string(), z.unknown()).nullish(),
  items: z.array(
    z
      .object({ title: z.string(), quantity: QueriedMoney, unit_price: QueriedMoney, is_tax_inclusive: z.boolean() })
      .nullable(),
  ),
  shipping_methods: z.array(z.object({ is_tax_inclusive: z.boolean() }).nullable()),
  item_subtotal: QueriedMoney,
  shipping_subtotal: QueriedMoney,
  tax_total: QueriedMoney,
  discount_subtotal: QueriedMoney,
  original_shipping_total: QueriedMoney,
  discount_total: QueriedMoney,
});

const CollectionWithCart = z.object({ cart: z.unknown().optional() }).optional();

const CART_FIELDS = [
  'shipping_address.*',
  'items.title',
  'items.quantity',
  'items.unit_price',
  'items.is_tax_inclusive',
  'shipping_methods.is_tax_inclusive',
  'item_subtotal',
  'shipping_subtotal',
  'tax_total',
  'discount_subtotal',
  'original_shipping_total',
  'discount_total',
];

async function findCartOfCollection(query: Pick<RemoteQueryFunction, 'graph'>, paymentCollectionId: string) {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: CART_FIELDS.map((field) => `cart.${field}`),
    filters: { id: paymentCollectionId },
  });
  const cart = CollectionWithCart.parse(data[0])?.cart;
  return cart ? CartOfCollection.parse(cart) : undefined;
}

async function findOrder(query: Pick<RemoteQueryFunction, 'graph'>, orderId: string) {
  const { data } = await query.graph({ entity: 'order', fields: CART_FIELDS, filters: { id: orderId } });
  return data[0] ? CartOfCollection.parse(data[0]) : undefined;
}

type Cart = z.infer<typeof CartOfCollection>;

function totalsOf(cart: Cart, items: { quantity: BigNumberInput; unit_price: BigNumberInput }[]) {
  const inclusive = [...cart.items, ...cart.shipping_methods].flatMap((part) => (part ? [part.is_tax_inclusive] : []));
  if (inclusive.every(Boolean)) {
    const grossItems = MathBN.sum(0, ...items.map((item) => MathBN.mult(item.unit_price, item.quantity)));
    return {
      item_subtotal: decimalOf(grossItems),
      shipping_subtotal: decimalOf(cart.original_shipping_total),
      discount_subtotal: decimalOf(cart.discount_total),
    };
  }
  if (inclusive.every((value) => !value)) {
    return {
      item_subtotal: decimalOf(cart.item_subtotal),
      shipping_subtotal: decimalOf(cart.shipping_subtotal),
      tax_total: decimalOf(cart.tax_total),
      discount_subtotal: decimalOf(cart.discount_subtotal),
    };
  }
  return null;
}

const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null);

function addressOf(address: Record<string, unknown>) {
  const fields: NonNullable<PayPalSessionData['paypal_checkout']['shipping_address']> = {
    first_name: stringOrNull(address['first_name']),
    last_name: stringOrNull(address['last_name']),
    address_1: stringOrNull(address['address_1']),
    address_2: stringOrNull(address['address_2']),
    city: stringOrNull(address['city']),
    province: stringOrNull(address['province']),
    postal_code: stringOrNull(address['postal_code']),
    country_code: stringOrNull(address['country_code']),
  };
  return Object.entries(fields).every(
    ([key, value]) => value !== null || address[key] === null || address[key] === undefined,
  )
    ? fields
    : null;
}

export function shippingAddressOf(cart: { shipping_address?: Record<string, unknown> | null | undefined }) {
  return cart.shipping_address ? addressOf(cart.shipping_address) : null;
}

function paypalCheckoutDetailsOf(cart: Cart) {
  const items = cart.items.flatMap((item) => (item ? [item] : []));
  const totals = totalsOf(cart, items);
  return {
    shipping_address: shippingAddressOf(cart),
    items: totals
      ? items.map((item) => ({
          title: item.title,
          quantity: Number(decimalOf(item.quantity)),
          unit_price: decimalOf(item.unit_price),
        }))
      : [],
    totals,
  };
}

const paypalCheckoutSessionDataOf = (cart: Cart): PayPalSessionData => ({
  paypal_checkout: paypalCheckoutDetailsOf(cart),
});

export async function paymentSessionDataWithCartDetails(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentCollectionId: string,
  providerId: string,
  clientData: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (providerId !== PAYPAL_PROVIDER_ID) {
    return clientData;
  }
  const cart = await findCartOfCollection(query, paymentCollectionId);
  return cart ? paypalCheckoutSessionDataOf(cart) : {};
}

export async function paymentSessionDataWithOrderDetails(
  query: Pick<RemoteQueryFunction, 'graph'>,
  orderId: string,
): Promise<Record<string, unknown>> {
  const order = await findOrder(query, orderId);
  return order ? paypalCheckoutSessionDataOf(order) : {};
}
