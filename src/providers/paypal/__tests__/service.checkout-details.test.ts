import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal } from '../_testing';
import { recordedReply } from './recorded';
import { sentOrderBodyOf } from './sent';

afterEach(() => vi.unstubAllGlobals());

const createOrder = { 'POST /v2/checkout/orders': recordedReply('order-created-with-details', 'create order') };

const address = {
  first_name: 'Erika',
  last_name: 'Muster',
  address_1: 'Musterstrasse 1',
  address_2: 'Hinterhaus',
  city: 'Berlin',
  province: null,
  postal_code: '10115',
  country_code: 'de',
};

const noParts = { shipping_subtotal: '0', discount_subtotal: '0' };

function checkout(overrides: Record<string, unknown> = {}) {
  return {
    shipping_address: address,
    items: [{ title: 'Ofen', quantity: 1, unit_price: '100' }],
    totals: { item_subtotal: '100', ...noParts },
    ...overrides,
  };
}

async function sentOrder(paypalCheckout: unknown, amount = 100) {
  const calls = mockPayPal(createOrder);
  const { service } = createService();
  await service.initiatePayment({
    amount,
    currency_code: 'eur',
    data: { session_id: 'payses_1', paypal_checkout: paypalCheckout },
  });
  return sentOrderBodyOf(calls[0]).purchase_units[0];
}

const withAddress = (overrides: Record<string, unknown>) =>
  checkout({ shipping_address: { ...address, ...overrides } });
const withItems = (items: unknown[], itemSubtotal: string) =>
  checkout({ items, totals: { item_subtotal: itemSubtotal, ...noParts } });

describe('checkout details: decimals', () => {
  it('sends the breakdown for decimals with several fraction digits', async () => {
    const unit = await sentOrder(withItems([{ title: 'Ofen', quantity: 1, unit_price: '10.55' }], '10.55'), 10.55);

    expect(unit.items).toEqual([
      { name: 'Ofen', quantity: '1', unit_amount: { currency_code: 'EUR', value: '10.55' } },
    ]);
  });

  it.each(['x100', '100x', '100.', '.5', '-100', '1e2'])(
    'treats unit price "%s" as malformed checkout data',
    async (price) => {
      const unit = await sentOrder(withItems([{ title: 'Ofen', quantity: 1, unit_price: price }], '100'));

      expect(unit).toEqual({ custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '100.00' } });
    },
  );
});

describe('checkout details: shipping address', () => {
  it.each(['AR', 'BR', 'CN', 'CA', 'IN', 'ID', 'JP', 'MX', 'TH', 'US'])(
    'requires a province for %s',
    async (country) => {
      const without = await sentOrder(withAddress({ country_code: country }));
      const withProvince = await sentOrder(withAddress({ country_code: country, province: 'X' }));

      expect([without.shipping, withProvince.shipping?.address?.admin_area_1]).toEqual([undefined, 'X']);
    },
  );

  it('accepts a country without province requirement and omits the empty province', async () => {
    const unit = await sentOrder(withAddress({ province: '  ' }));

    expect(unit.shipping?.address).not.toHaveProperty('admin_area_1');
  });

  it.each(['d', 'deu', '1de', 'd1', ''])('drops the address for country code "%s"', async (country) => {
    const unit = await sentOrder(withAddress({ country_code: country }));

    expect(unit).not.toHaveProperty('shipping');
  });

  it.each([
    ['first_name', 300],
    ['address_1', 300],
    ['address_2', 300],
    ['city', 120],
    ['province', 300],
    ['postal_code', 60],
  ])('keeps %s at its limit of %i and drops the address one character above', async (field, limit) => {
    const overrides = (length: number) => ({
      country_code: 'us',
      province: 'CA',
      last_name: null,
      [field]: 'x'.repeat(length),
    });
    const atLimit = await sentOrder(withAddress(overrides(limit)));
    const aboveLimit = await sentOrder(withAddress(overrides(limit + 1)));

    expect([atLimit.shipping !== undefined, aboveLimit.shipping]).toEqual([true, undefined]);
  });

  it('measures the full name across first and last name', async () => {
    const atLimit = await sentOrder(withAddress({ first_name: 'a'.repeat(150), last_name: 'b'.repeat(149) }));
    const aboveLimit = await sentOrder(withAddress({ first_name: 'a'.repeat(150), last_name: 'b'.repeat(150) }));

    expect([atLimit.shipping?.name?.full_name.length, aboveLimit.shipping]).toEqual([300, undefined]);
  });

  it.each([
    ['first and last name', { first_name: ' Erika ', last_name: ' Muster ' }, 'Erika Muster'],
    ['only a last name', { first_name: null, last_name: 'Muster' }, 'Muster'],
    ['only a first name', { first_name: 'Erika', last_name: '  ' }, 'Erika'],
  ])('builds the full name from %s', async (_name, names, fullName) => {
    const unit = await sentOrder(withAddress(names));

    expect(unit.shipping?.name).toEqual({ full_name: fullName });
  });

  it('trims address parts and uppercases the country code', async () => {
    const unit = await sentOrder(withAddress({ address_1: ' Weg 1 ', city: ' Wien ', country_code: ' at ' }));

    expect(unit.shipping?.address).toMatchObject({ address_line_1: 'Weg 1', admin_area_2: 'Wien', country_code: 'AT' });
  });

  it.each([
    ['name', { first_name: null, last_name: ' ' }],
    ['address_1', { address_1: ' ' }],
    ['city', { city: ' ' }],
    ['postal_code', { postal_code: ' ' }],
  ])('drops the address without %s', async (_field, blank) => {
    const unit = await sentOrder(withAddress(blank));

    expect(unit).not.toHaveProperty('shipping');
  });

  it.each([null, undefined])('sends items and breakdown without an address when it is %s', async (shipping) => {
    const unit = await sentOrder(checkout({ shipping_address: shipping }));

    expect([unit.shipping, unit.items?.length]).toEqual([undefined, 1]);
  });
});

describe('checkout details: items', () => {
  it('trims item names', async () => {
    const unit = await sentOrder(withItems([{ title: '  Ofen  ', quantity: 1, unit_price: '100' }], '100'));

    expect(unit.items?.[0]?.name).toBe('Ofen');
  });

  it('sends no items for an empty list even when the totals are zero', async () => {
    const unit = await sentOrder(withItems([], '0'), 0);

    expect({ ...unit, shipping: typeof unit.shipping }).toEqual({
      custom_id: 'payses_1',
      amount: { currency_code: 'EUR', value: '0.00' },
      shipping: 'object',
    });
  });

  it('drops items and breakdown when an item name is blank', async () => {
    const unit = await sentOrder(withItems([{ title: '  ', quantity: 1, unit_price: '100' }], '100'));

    expect(unit).not.toHaveProperty('items');
  });

  it('drops items and breakdown when one of several item names is blank', async () => {
    const unit = await sentOrder(
      withItems(
        [
          { title: 'Ofen', quantity: 1, unit_price: '50' },
          { title: ' ', quantity: 1, unit_price: '50' },
        ],
        '100',
      ),
    );

    expect(unit).not.toHaveProperty('items');
  });

  it('keeps a quantity of ten digits and drops items above that', async () => {
    const zero = { title: 'Ofen', unit_price: '0' };
    const atLimit = await sentOrder(withItems([{ ...zero, quantity: 1_000_000_000 }], '0'), 0);
    const aboveLimit = await sentOrder(withItems([{ ...zero, quantity: 10_000_000_000 }], '0'), 0);

    expect([atLimit.items?.[0]?.quantity, aboveLimit.items]).toEqual(['1000000000', undefined]);
  });

  it('drops items and breakdown when one of several quantities is too long', async () => {
    const unit = await sentOrder(
      withItems(
        [
          { title: 'Ofen', quantity: 1, unit_price: '100' },
          { title: 'Rohr', quantity: 10_000_000_000, unit_price: '0' },
        ],
        '100',
      ),
    );

    expect(unit).not.toHaveProperty('items');
  });
});
