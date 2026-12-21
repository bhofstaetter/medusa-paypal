import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it } from 'vitest';

import { paymentSessionDataWithCartDetails, paymentSessionDataWithOrderDetails } from '../lib/checkout-details';

type Cart = Record<string, unknown>;

function cartOf(overrides: Cart = {}): Cart {
  return {
    shipping_address: null,
    items: [{ title: 'Ofen', quantity: 2, unit_price: 100, is_tax_inclusive: true }],
    shipping_methods: [{ is_tax_inclusive: true }],
    item_subtotal: 168.07,
    shipping_subtotal: 8.4,
    tax_total: 33.53,
    discount_subtotal: 4.2,
    original_shipping_total: 10,
    discount_total: 5,
    ...overrides,
  };
}

async function detailsOf(cart: Cart) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
  const query = { graph: () => Promise.resolve({ data: [{ cart }] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
  const data = await paymentSessionDataWithCartDetails(query, 'pay_col_1', 'pp_paypal_paypal', {
    paypal_checkout: 'forged',
  });
  return data?.['paypal_checkout'];
}

describe('paymentSessionDataWithCartDetails', () => {
  it('breaks tax-inclusive carts down gross: item total, shipping before discount, total discount, no tax', async () => {
    expect(await detailsOf(cartOf())).toMatchObject({
      items: [{ title: 'Ofen', quantity: 2, unit_price: '100' }],
      totals: { item_subtotal: '200', shipping_subtotal: '10', discount_subtotal: '5' },
    });
    expect(await detailsOf(cartOf())).not.toHaveProperty('totals.tax_total');
  });

  it('breaks tax-exclusive carts down net with tax', async () => {
    const cart = cartOf({
      items: [{ title: 'Ofen', quantity: 2, unit_price: 100, is_tax_inclusive: false }],
      shipping_methods: [{ is_tax_inclusive: false }],
      item_subtotal: 200,
      shipping_subtotal: 10,
      tax_total: 5,
      discount_subtotal: 5,
    });

    expect(await detailsOf(cart)).toMatchObject({
      totals: { item_subtotal: '200', shipping_subtotal: '10', tax_total: '5', discount_subtotal: '5' },
    });
  });

  it('drops every client data key for PayPal and keeps them for other providers', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph: () => Promise.resolve({ data: [{ cart: cartOf() }] }) } as unknown as Pick<
      RemoteQueryFunction,
      'graph'
    >;
    const clientData = { paypal_order_id: 'FORGED', session_id: 'payses_x' };

    const paypal = await paymentSessionDataWithCartDetails(query, 'pay_col_1', 'pp_paypal_paypal', clientData);
    const other = await paymentSessionDataWithCartDetails(query, 'pay_col_1', 'pp_stripe_stripe', clientData);

    expect({ paypalKeys: Object.keys(paypal ?? {}), other }).toEqual({
      paypalKeys: ['paypal_checkout'],
      other: clientData,
    });
  });

  it('sends empty data for PayPal when the collection has no cart', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph: () => Promise.resolve({ data: [{ cart: null }] }) } as unknown as Pick<
      RemoteQueryFunction,
      'graph'
    >;

    expect(
      await paymentSessionDataWithCartDetails(query, 'pay_col_1', 'pp_paypal_paypal', { paypal_order_id: 'FORGED' }),
    ).toEqual({});
  });

  it('copies exactly the eight address fields as text and turns missing fields into null', async () => {
    const shippingAddress = {
      id: 'addr_1',
      metadata: {},
      first_name: 'Erika',
      last_name: 'Muster',
      address_1: 'Musterstrasse 1',
      city: 'Berlin',
      postal_code: '10115',
      country_code: 'de',
    };

    expect(await detailsOf(cartOf({ shipping_address: shippingAddress }))).toHaveProperty('shipping_address', {
      first_name: 'Erika',
      last_name: 'Muster',
      address_1: 'Musterstrasse 1',
      address_2: null,
      city: 'Berlin',
      province: null,
      postal_code: '10115',
      country_code: 'de',
    });
  });

  it('keeps the address line 2 and the province the customer entered', async () => {
    const shippingAddress = {
      first_name: 'Erika',
      last_name: 'Muster',
      address_1: 'Musterstrasse 1',
      address_2: 'Hinterhaus',
      city: 'München',
      province: 'BY',
      postal_code: '80331',
      country_code: 'de',
    };

    expect(await detailsOf(cartOf({ shipping_address: shippingAddress }))).toHaveProperty(
      'shipping_address',
      shippingAddress,
    );
  });

  it('sends no address but still the items when an address field is not text', async () => {
    const shippingAddress = {
      first_name: 'Erika',
      last_name: 'Muster',
      address_1: 'Musterstrasse 1',
      address_2: 7,
      city: 'Berlin',
      postal_code: '10115',
      country_code: 'de',
    };

    expect(await detailsOf(cartOf({ shipping_address: shippingAddress }))).toMatchObject({
      shipping_address: null,
      items: [{ title: 'Ofen', quantity: 2, unit_price: '100' }],
    });
  });

  it('sends no breakdown for carts mixing tax-inclusive and tax-exclusive parts', async () => {
    const cart = cartOf({ shipping_methods: [{ is_tax_inclusive: false }] });

    expect(await detailsOf(cart)).toMatchObject({ items: [], totals: null });
  });
});

describe('paymentSessionDataWithOrderDetails', () => {
  it('breaks an order down like a cart', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph: () => Promise.resolve({ data: [cartOf()] }) } as unknown as Pick<
      RemoteQueryFunction,
      'graph'
    >;

    expect(await paymentSessionDataWithOrderDetails(query, 'order_1')).toMatchObject({
      paypal_checkout: { items: [{ title: 'Ofen', quantity: 2, unit_price: '100' }], totals: { item_subtotal: '200' } },
    });
  });

  it('sends empty data when the order is unknown', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph: () => Promise.resolve({ data: [] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;

    expect(await paymentSessionDataWithOrderDetails(query, 'order_1')).toEqual({});
  });
});
