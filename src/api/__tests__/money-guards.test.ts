import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../providers/paypal/_testing';
import { ORDER_PATH, capture, paypalOrder } from '../../workflows/paypal-reconciliation/_testing';
import { sendThroughGuards, shopOf } from './guarded-request';

const PAYPAL = 'pp_paypal_paypal';
const STRIPE = 'pp_stripe_stripe';
const START_SESSION = 'POST /store/payment-collections/paycol_1/payment-sessions';
const HELD_REFUSAL = 'PayPal already holds a payment for this cart';

afterEach(() => {
  vi.unstubAllGlobals();
});

const ADDRESS = {
  first_name: 'Erika',
  last_name: 'Muster',
  address_1: 'Musterstrasse 1',
  address_2: null,
  city: 'Berlin',
  province: null,
  postal_code: '10115',
  country_code: 'de',
};
const cart = {
  id: 'cart_1',
  completed_at: null,
  shipping_address: { id: 'addr_1', ...ADDRESS },
  items: [{ title: 'Ofen', quantity: 2, unit_price: 100, is_tax_inclusive: true }],
  shipping_methods: [{ is_tax_inclusive: true }],
  item_subtotal: 168.07,
  shipping_subtotal: 8.4,
  tax_total: 33.53,
  discount_subtotal: 4.2,
  original_shipping_total: 10,
  discount_total: 5,
};
const PAYPAL_DATA_OF_CART = {
  paypal_checkout: {
    shipping_address: ADDRESS,
    items: [{ title: 'Ofen', quantity: 2, unit_price: '100' }],
    totals: { item_subtotal: '200', shipping_subtotal: '10', discount_subtotal: '5' },
  },
};
const FORGED_DATA = { paypal_order_id: 'FORGED', paypal_checkout: { totals: { item_subtotal: '0.01' } } };

const chargedSession = {
  id: 'payses_1',
  provider_id: PAYPAL,
  data: { paypal_order_id: 'ORDER1', status: 'APPROVED', payment_requested_at: '2026-01-10T12:00:00Z' },
};
const payPalHoldsTheMoney = () =>
  mockPayPal({ [ORDER_PATH]: { body: paypalOrder({ captures: [capture('COMPLETED')] }) } });

const captureOfAmount = (amount: number, provider_id = PAYPAL) => {
  const { container } = shopOf({ payment: [{ id: 'pay_1', provider_id, amount: 10, captures: [] }] });
  return sendThroughGuards('POST /admin/payments/pay_1/capture', { container, body: { amount } });
};

describe('capture of a payment in the admin', () => {
  it('refuses a part of a PayPal payment, which PayPal would close with the rest uncaptured', async () => {
    await expect(captureOfAmount(4)).rejects.toThrow(
      'PayPal payments can only be captured in full: 10 is open, 4 was requested',
    );
  });

  it('lets the full amount and a part of another provider through', async () => {
    const answers = [await captureOfAmount(10), await captureOfAmount(4, STRIPE)];

    expect(answers.map(({ sent }) => sent)).toEqual([[{}], [{}]]);
  });
});

describe('new payment session', () => {
  it('refuses a session on the collection of a payment link, whose token the caller did not send', async () => {
    const { container } = shopOf({
      payment_collection: [{ id: 'paycol_1', cart: null, metadata: { payment_link_token: 'secret' } }],
    });

    await expect(sendThroughGuards(START_SESSION, { container, body: { provider_id: STRIPE } })).rejects.toThrow(
      'belongs to a payment link',
    );
  });

  it('refuses a session next to one that PayPal charged, at once and without a lock of its own', async () => {
    payPalHoldsTheMoney();
    const { container, lockedKeys } = shopOf({
      payment_collection: [{ id: 'paycol_1', cart, metadata: null, payment_sessions: [chargedSession] }],
    });

    await expect(sendThroughGuards(START_SESSION, { container, body: { provider_id: PAYPAL } })).rejects.toThrow(
      HELD_REFUSAL,
    );
    expect(lockedKeys).toEqual([]);
  });

  it.each([START_SESSION, 'POST /admin/payment-collections/paycol_1/payment-sessions'] as const)(
    '%s replaces the PayPal data of the caller by the amounts of the cart and keeps the data for another provider',
    async (request) => {
      const { container } = shopOf({
        payment_collection: [{ id: 'paycol_1', cart, metadata: null, payment_sessions: [] }],
      });
      const started = async (provider_id: string) => {
        const { atRoute } = await sendThroughGuards(request, { container, body: { provider_id, data: FORGED_DATA } });
        return [atRoute.body, atRoute.validatedBody];
      };

      const paypal = { provider_id: PAYPAL, data: PAYPAL_DATA_OF_CART };
      const stripe = { provider_id: STRIPE, data: FORGED_DATA };
      expect([await started(PAYPAL), await started(STRIPE)]).toEqual([
        [paypal, paypal],
        [stripe, stripe],
      ]);
    },
  );
});

describe('cart and collection whose payment PayPal holds', () => {
  it.each([
    'POST /store/carts/cart_1',
    'POST /store/carts/cart_1/line-items',
    'POST /store/carts/cart_1/line-items/item_1',
    'DELETE /store/carts/cart_1/line-items/item_1',
    'POST /store/carts/cart_1/promotions',
    'DELETE /store/carts/cart_1/promotions',
    'POST /store/carts/cart_1/shipping-methods',
    'POST /store/carts/cart_1/taxes',
    'POST /store/carts/cart_1/customer',
  ] as const)('refuses %s', async (request) => {
    payPalHoldsTheMoney();
    const { container } = shopOf({
      cart: [{ ...cart, payment_collection: { payment_sessions: [chargedSession] } }],
    });

    await expect(sendThroughGuards(request, { container })).rejects.toThrow(HELD_REFUSAL);
  });

  it('refuses the delete of a charged collection with the text of the delete', async () => {
    payPalHoldsTheMoney();
    const { container } = shopOf({
      payment_collection: [{ id: 'paycol_1', cart: null, payment_sessions: [chargedSession] }],
    });

    await expect(sendThroughGuards('DELETE /admin/payment-collections/paycol_1', { container })).rejects.toThrow(
      'so it cannot be deleted',
    );
  });
});

describe('completion of a cart', () => {
  it('stores how the buyer pays in the PayPal session of this cart before Medusa completes it', async () => {
    const session = {
      id: 'payses_1',
      provider_id: PAYPAL,
      status: 'pending',
      amount: 205,
      currency_code: 'eur',
      data: { paypal_order_id: 'ORDER1' },
    };
    const before = { ...session };
    const updatePaymentSession = ({ id, ...changes }: typeof session) =>
      Promise.resolve(id === session.id && Object.assign(session, changes));
    const { container } = shopOf(
      { cart: [{ id: 'cart_1', payment_collection: { payment_sessions: [session] } }] },
      { updatePaymentSession },
    );

    const { sent, atRoute } = await sendThroughGuards('POST /store/carts/cart_1/complete', {
      container,
      body: { paypal_funding_source: 'sepa' },
      answer: { type: 'order' },
      stored: session,
    });

    expect({ sent, stored: atRoute.stored }).toEqual({
      sent: [{ type: 'order' }],
      stored: { ...before, data: { paypal_order_id: 'ORDER1', funding_source: 'sepa' } },
    });
  });
});
