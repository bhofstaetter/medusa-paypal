import { describe, expect, it } from 'vitest';

import { assertPayPalSessionsMatchCart } from '../index';

const APPROVED_ADDRESS = {
  first_name: 'Erika',
  last_name: 'Muster',
  address_1: 'Musterstrasse 1',
  address_2: null,
  city: 'Berlin',
  province: null,
  postal_code: '10115',
  country_code: 'de',
};

const CART_ADDRESS = { id: 'caaddr_1', ...APPROVED_ADDRESS, company: null, phone: '030 1234', metadata: null };

const cartWith = (
  session: { provider_id?: string; amount?: number; currency_code?: string; data?: Record<string, unknown> | null },
  shippingAddress: Record<string, unknown> | null = CART_ADDRESS,
) => ({
  id: 'cart_1',
  total: 100,
  currency_code: 'eur',
  shipping_address: shippingAddress,
  payment_collection: {
    payment_sessions: [
      {
        id: 'payses_1',
        provider_id: 'pp_paypal_paypal',
        amount: 100,
        currency_code: 'EUR',
        data: { paypal_order_id: 'ORDER1', paypal_checkout: { shipping_address: APPROVED_ADDRESS } },
        ...session,
      },
    ],
  },
});

describe('assertPayPalSessionsMatchCart', () => {
  it('accepts a PayPal session with the cart amount and currency, ignoring case', () => {
    expect(() => assertPayPalSessionsMatchCart(cartWith({}))).not.toThrow();
  });

  it('rejects a PayPal session in another currency', () => {
    expect(() => assertPayPalSessionsMatchCart(cartWith({ currency_code: 'USD' }))).toThrow(
      /does not match the cart total/,
    );
  });

  it('rejects a PayPal session with another amount', () => {
    expect(() => assertPayPalSessionsMatchCart(cartWith({ amount: 90 }))).toThrow(/does not match the cart total/);
  });

  it('ignores sessions of other providers', () => {
    expect(() =>
      assertPayPalSessionsMatchCart(cartWith({ provider_id: 'pp_system_default', amount: 1, data: {} })),
    ).not.toThrow();
  });

  it('rejects a PayPal session whose approved shipping address differs from the cart', () => {
    const moved = cartWith({}, { ...CART_ADDRESS, address_1: 'Andere Strasse 99' });

    expect(() => assertPayPalSessionsMatchCart(moved)).toThrow(/shipping address changed after PayPal approval/);
  });

  it('rejects a PayPal session whose approved province differs from the cart', () => {
    const moved = cartWith({}, { ...CART_ADDRESS, country_code: 'us', province: 'NY' });
    const approved = { ...APPROVED_ADDRESS, country_code: 'us', province: 'CA' };

    expect(() =>
      assertPayPalSessionsMatchCart(
        cartWith({ data: { paypal_checkout: { shipping_address: approved } } }, moved.shipping_address),
      ),
    ).toThrow(/shipping address changed after PayPal approval/);
  });

  it('accepts a session when only phone, email or billing address changed', () => {
    const cart = {
      ...cartWith({}, { ...CART_ADDRESS, phone: '040 9876', metadata: { note: 'x' } }),
      email: 'other@example.com',
      billing_address: { ...CART_ADDRESS, address_1: 'Rechnungsweg 2' },
    };

    expect(() => assertPayPalSessionsMatchCart(cart)).not.toThrow();
  });

  it('accepts a session approved without shipping address for a cart without one', () => {
    const cart = cartWith({ data: { paypal_checkout: { items: [], totals: null } } }, null);

    expect(() => assertPayPalSessionsMatchCart(cart)).not.toThrow();
  });

  it.each([
    ['no data', null],
    ['no checkout details', { paypal_order_id: 'ORDER1' }],
  ])('rejects a PayPal session with %s approved at PayPal', (_name, data) => {
    expect(() => assertPayPalSessionsMatchCart(cartWith({ data }))).toThrow(/shipping address/);
  });
});
