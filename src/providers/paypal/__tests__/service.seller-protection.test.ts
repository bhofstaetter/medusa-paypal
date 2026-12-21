import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal } from '../_testing';
import { recordedReply } from './recorded';
import { sentOrderBodyOf } from './sent';

afterEach(() => vi.unstubAllGlobals());

const createOrder = { 'POST /v2/checkout/orders': recordedReply('order-created', 'create order') };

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

function checkout(overrides: Record<string, unknown> = {}) {
  return {
    shipping_address: address,
    items: [{ title: 'Kachelofen', quantity: 2, unit_price: '100' }],
    totals: { item_subtotal: '200', shipping_subtotal: '10', tax_total: '5', discount_subtotal: '5' },
    ...overrides,
  };
}

async function sentOrder(paypalCheckout: unknown, amount = 210, currency = 'eur') {
  const calls = mockPayPal(createOrder);
  const { service } = createService({ auto_capture: false });
  await service.initiatePayment({
    amount,
    currency_code: currency,
    data: { session_id: 'payses_1', paypal_checkout: paypalCheckout },
  });
  return sentOrderBodyOf(calls[0]);
}

describe('initiatePayment seller protection', () => {
  it('sends the shipping address, items and breakdown that add up to the amount', async () => {
    const body = await sentOrder(checkout());

    expect(body).toEqual({
      intent: 'AUTHORIZE',
      payment_source: { paypal: { experience_context: { shipping_preference: 'SET_PROVIDED_ADDRESS' } } },
      purchase_units: [
        {
          custom_id: 'payses_1',
          amount: {
            currency_code: 'EUR',
            value: '210.00',
            breakdown: {
              item_total: { currency_code: 'EUR', value: '200.00' },
              shipping: { currency_code: 'EUR', value: '10.00' },
              tax_total: { currency_code: 'EUR', value: '5.00' },
              discount: { currency_code: 'EUR', value: '5.00' },
            },
          },
          items: [{ name: 'Kachelofen', quantity: '2', unit_amount: { currency_code: 'EUR', value: '100.00' } }],
          shipping: {
            name: { full_name: 'Erika Muster' },
            address: {
              address_line_1: 'Musterstrasse 1',
              address_line_2: 'Hinterhaus',
              admin_area_2: 'Berlin',
              postal_code: '10115',
              country_code: 'DE',
            },
          },
        },
      ],
    });
  });

  it('keeps the amount unchanged and drops the breakdown when the parts do not add up', async () => {
    const body = await sentOrder(checkout({ totals: { ...checkout().totals, tax_total: '19' } }));

    expect(body.purchase_units[0].amount).toEqual({ currency_code: 'EUR', value: '210.00' });
    expect(body.purchase_units[0]).not.toHaveProperty('items');
    expect(body.purchase_units[0].shipping?.address?.country_code).toBe('DE');
    expect(body.payment_source?.paypal.experience_context.shipping_preference).toBe('SET_PROVIDED_ADDRESS');
  });

  it('drops items and breakdown when the item total is not the sum of unit amount times quantity', async () => {
    const body = await sentOrder(checkout({ totals: { ...checkout().totals, item_subtotal: '190', tax_total: '15' } }));

    expect(body.purchase_units[0].amount).not.toHaveProperty('breakdown');
    expect(body.purchase_units[0]).not.toHaveProperty('items');
  });

  it.each([{ ...address, postal_code: null }, null])(
    'sends items and breakdown and asks PayPal for no shipping address when none is complete %#',
    async (shippingAddress) => {
      const body = await sentOrder(checkout({ shipping_address: shippingAddress }));

      expect(body.payment_source).toEqual({ paypal: { experience_context: { shipping_preference: 'NO_SHIPPING' } } });
      expect(body.purchase_units[0]).not.toHaveProperty('shipping');
      expect(body.purchase_units[0]).toHaveProperty('items');
    },
  );

  it.each([
    undefined,
    { shipping_address: 'elsewhere' },
    checkout({ items: 'many' }),
    checkout({ items: [{ title: 'Ofen', quantity: 1.5, unit_price: '100' }] }),
  ])(
    'sends the plain order without a shipping address for missing or malformed checkout data %#',
    async (paypalCheckout) => {
      const body = await sentOrder(paypalCheckout);

      const plainUnit = { custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '210.00' } };
      expect(body).toEqual({
        intent: 'AUTHORIZE',
        payment_source: { paypal: { experience_context: { shipping_preference: 'NO_SHIPPING' } } },
        purchase_units: [plainUnit],
      });
    },
  );

  it('requires a state for US addresses', async () => {
    const usAddress = { ...address, country_code: 'us', province: null };
    const without = await sentOrder(checkout({ shipping_address: usAddress }));
    const withState = await sentOrder(checkout({ shipping_address: { ...usAddress, province: 'CA' } }));

    expect(without.purchase_units[0]).not.toHaveProperty('shipping');
    expect(without.payment_source?.paypal.experience_context.shipping_preference).toBe('NO_SHIPPING');
    expect(withState.purchase_units[0].shipping?.address).toMatchObject({ admin_area_1: 'CA', country_code: 'US' });
  });

  it('refuses an address that exceeds the PayPal length limits instead of cutting it', async () => {
    const body = await sentOrder(checkout({ shipping_address: { ...address, city: 'x'.repeat(121) } }));

    expect(body.purchase_units[0]).not.toHaveProperty('shipping');
  });

  it('shortens item names to 127 characters', async () => {
    const body = await sentOrder(checkout({ items: [{ title: 'k'.repeat(200), quantity: 2, unit_price: '100' }] }));

    expect(body.purchase_units[0].items?.[0]?.name).toBe('k'.repeat(127));
  });

  it.each([
    { case: '126 ASCII + emoji', title: `${'k'.repeat(126)}🔥`, name: 'k'.repeat(126) },
    { case: 'exactly 127 UTF-16 units', title: `${'k'.repeat(125)}🔥`, name: `${'k'.repeat(125)}🔥` },
    { case: 'pair ending at the cut', title: `${'k'.repeat(125)}🔥🔥`, name: `${'k'.repeat(125)}🔥` },
    {
      case: 'umlauts and emoji',
      title: `e2e-${'Ä'.repeat(100)}${'ö'.repeat(20)}🔥🔥🔥`,
      name: `e2e-${'Ä'.repeat(100)}${'ö'.repeat(20)}🔥`,
    },
  ])('shortens item names to 127 UTF-16 units without splitting a surrogate pair ($case)', async ({ title, name }) => {
    const body = await sentOrder(checkout({ items: [{ title, quantity: 2, unit_price: '100' }] }));

    expect(body.purchase_units[0].items?.[0]?.name).toBe(name);
  });

  it('counts address limits in UTF-16 units like PayPal', async () => {
    const body = await sentOrder(checkout({ shipping_address: { ...address, city: '🔥'.repeat(61) } }));

    expect(body.purchase_units[0]).not.toHaveProperty('shipping');
  });

  it('rounds unit amounts to the currency decimals', async () => {
    const body = await sentOrder(
      checkout({
        items: [{ title: 'Ofen', quantity: 1, unit_price: '1000' }],
        totals: { item_subtotal: '1000', shipping_subtotal: '0', tax_total: '0', discount_subtotal: '0' },
      }),
      1000,
      'jpy',
    );

    expect(body.purchase_units[0].amount?.breakdown?.item_total).toEqual({ currency_code: 'JPY', value: '1000' });
  });
  it('sends a gross breakdown without tax_total when the parts add up to the amount', async () => {
    const body = await sentOrder(
      checkout({ totals: { item_subtotal: '200', shipping_subtotal: '10', discount_subtotal: '5' } }),
      205,
    );

    expect(body.purchase_units[0].amount?.breakdown).toEqual({
      item_total: { currency_code: 'EUR', value: '200.00' },
      shipping: { currency_code: 'EUR', value: '10.00' },
      discount: { currency_code: 'EUR', value: '5.00' },
    });
  });

  it('sends only the address when the cart gives no totals', async () => {
    const body = await sentOrder(checkout({ items: [], totals: null }));

    expect(body.purchase_units[0]).not.toHaveProperty('items');
    expect(body.purchase_units[0]).toHaveProperty('shipping');
  });
});
