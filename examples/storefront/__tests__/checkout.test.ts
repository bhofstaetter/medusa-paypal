import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { isNotFound } from '@tanstack/react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { completePayPalCheckout, getPayPalCheckout, startPayPalPayment } from '../checkout';

const NOT_ENOUGH_STOCK_TEXT = 'Not enough stock available';

const medusaFake = vi.hoisted(() => ({
  store: {
    cart: { retrieve: vi.fn<(id: string) => Promise<unknown>>(), complete: vi.fn<(id: string) => Promise<unknown>>() },
    payment: { initiatePaymentSession: vi.fn<(cart: unknown, body: unknown) => Promise<unknown>>() },
  },
  client: { fetch: vi.fn<(path: string, init: unknown) => Promise<unknown>>() },
}));

// createServerFn(...).handler(fn) and .validator(schema).handler(fn) become plain functions that call fn with { data }
const handlerOf = vi.hoisted(
  () =>
    (parse: (data: unknown) => unknown) =>
    (fn: (input: { data: unknown }) => unknown) =>
    (input?: { data: unknown }) =>
      fn({ data: parse(input?.data) }),
);
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => ({
    handler: handlerOf((data) => data),
    validator: (schema: { parse: (data: unknown) => unknown }) => ({
      handler: handlerOf((data) => schema.parse(data)),
    }),
  }),
}));
vi.mock('@tanstack/react-start/server', () => ({ getCookie: () => 'cart_1' }));
vi.mock('../medusa', () => ({ medusa: () => medusaFake }));

const sessionData = { paypal_order_id: 'PP-1', intent: 'CAPTURE' as const };

function sessionWith(data: unknown) {
  medusaFake.store.payment.initiatePaymentSession.mockResolvedValue({
    payment_collection: { payment_sessions: [{ provider_id: 'pp_paypal_paypal', data }] },
  });
}

describe('getPayPalCheckout', () => {
  it('answers not found without a cart', async () => {
    medusaFake.store.cart.retrieve.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));

    await expect(getPayPalCheckout()).rejects.toSatisfy(isNotFound);
  });

  it('answers not found for a completed cart that has no order', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValueOnce({
      cart: { id: 'cart_1', completed_at: '2026-12-19T10:00:00Z' },
    });
    medusaFake.store.cart.complete.mockRejectedValueOnce(Object.assign(new Error('expired'), { status: 400 }));

    await expect(getPayPalCheckout()).rejects.toSatisfy(isNotFound);
  });
});

describe('startPayPalPayment', () => {
  beforeEach(() => {
    medusaFake.store.cart.retrieve.mockResolvedValue({ cart: { id: 'cart_1', completed_at: null } });
  });

  it('returns the approve_url of the session as approveUrl', async () => {
    sessionWith({ ...sessionData, approve_url: 'https://www.paypal.com/checkoutnow?token=PP-1' });

    await expect(startPayPalPayment()).resolves.toEqual({
      paypalOrderId: 'PP-1',
      intent: 'CAPTURE',
      approveUrl: 'https://www.paypal.com/checkoutnow?token=PP-1',
    });
  });

  it('omits approveUrl when the session has none', async () => {
    sessionWith(sessionData);

    const result = await startPayPalPayment();

    expect(result).toEqual({ paypalOrderId: 'PP-1', intent: 'CAPTURE' });
    expect(result).not.toHaveProperty('approveUrl');
  });

  it('throws when approve_url is not a URL', async () => {
    sessionWith({ ...sessionData, approve_url: 'not a url' });

    await expect(startPayPalPayment()).rejects.toThrow('Invalid URL');
  });

  // The browser follows the link; PayPal's own is https
  it.each([
    'http://www.paypal.com/checkoutnow?token=PP-1',
    'javascript:alert(1)',
    'xhttps://www.paypal.com/checkoutnow?token=PP-1',
    'httpsx://www.paypal.com/checkoutnow?token=PP-1',
  ])('throws when approve_url is %j', async (approve_url) => {
    sessionWith({ ...sessionData, approve_url });

    await expect(startPayPalPayment()).rejects.toThrow('Invalid URL');
  });

  // The guard answers before the delete; the provider answers when a capture lands between the guard and the delete
  // (integration-tests/checkout.test.ts pins both codes over HTTP)
  it.each(['paypal_payment_held', 'payment_session_already_paid'])(
    'returns paymentHeld when the backend refuses a new session with 400 %s',
    async (code) => {
      medusaFake.store.payment.initiatePaymentSession.mockRejectedValue(
        Object.assign(new Error('refused'), { status: 400, code }),
      );

      await expect(startPayPalPayment()).resolves.toBe('paymentHeld');
    },
  );

  // A failed PayPal read in deletePayment ends as 500 without code: the outcome is unclear, not held
  it.each([
    [500, undefined],
    [400, undefined],
    [500, 'paypal_payment_held'],
  ])('rethrows a refusal with status %s and code %s', async (status, code) => {
    const refusal = Object.assign(new Error('refused'), { status, code });
    medusaFake.store.payment.initiatePaymentSession.mockRejectedValue(refusal);

    await expect(startPayPalPayment()).rejects.toBe(refusal);
  });
});

describe('completePayPalCheckout', () => {
  beforeEach(() => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [{ provider_id: 'pp_paypal_paypal', status: 'pending', data: { paypal_order_id: 'PP-1' } }],
        },
      },
    });
    medusaFake.client.fetch.mockResolvedValue({ type: 'order', order: { id: 'order_1' } });
  });

  it('completes the cart when the approved PayPal order is the one of its session', async () => {
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toEqual({ orderId: 'order_1' });
    expect(medusaFake.client.fetch).toHaveBeenCalledExactlyOnceWith('/store/carts/cart_1/complete', {
      method: 'POST',
      body: { paypal_funding_source: undefined },
    });
  });

  // A return URL can carry any token; only the payment of the cart's session may complete it
  it('completes nothing when the approved PayPal order is not the one of the session', async () => {
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-OTHER' } })).resolves.toBe('sessionReplaced');
    expect(medusaFake.client.fetch).not.toHaveBeenCalled();
  });

  it.each([[undefined], [{}]])('completes nothing when the cart has the payment collection %j', async (collection) => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: { id: 'cart_1', completed_at: null, payment_collection: collection },
    });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('sessionReplaced');
    expect(medusaFake.client.fetch).not.toHaveBeenCalled();
  });

  it('completes nothing when the cart has no PayPal session', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: { id: 'cart_1', completed_at: null, payment_collection: { payment_sessions: [] } },
    });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('sessionReplaced');
    expect(medusaFake.client.fetch).not.toHaveBeenCalled();
  });

  // An old completed cart of this browser must not answer for a payment made elsewhere
  it('reports no order of a completed cart for another PayPal order', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: '2026-12-19T10:00:00Z',
        payment_collection: {
          payment_sessions: [
            { provider_id: 'pp_paypal_paypal', status: 'captured', data: { paypal_order_id: 'PP-1' } },
          ],
        },
      },
    });
    medusaFake.store.cart.complete.mockResolvedValue({ type: 'order', order: { id: 'order_old' } });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-OTHER' } })).resolves.toBe('sessionReplaced');
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toEqual({
      orderId: 'order_old',
    });
    expect(medusaFake.store.cart.complete).toHaveBeenCalledOnce();
  });

  it("reports soldOut for the 400 of Medusa's inventory check while PayPal holds no money", async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [
            {
              provider_id: 'pp_paypal_paypal',
              status: 'pending',
              data: { paypal_order_id: 'PP-1', status: 'APPROVED' },
            },
          ],
        },
      },
    });
    medusaFake.client.fetch.mockRejectedValue(
      Object.assign(new Error(`${NOT_ENOUGH_STOCK_TEXT} for item iitem_1 at location sloc_1`), { status: 400 }),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('soldOut');
  });

  it('reports cartChanged for the 400 of the shipping address check while PayPal holds no money', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [
            {
              provider_id: 'pp_paypal_paypal',
              status: 'pending',
              data: { paypal_order_id: 'PP-1', status: 'APPROVED' },
            },
          ],
        },
      },
    });
    medusaFake.client.fetch.mockRejectedValue(
      Object.assign(
        new Error(
          'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
        ),
        { status: 400 },
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('cartChanged');
  });

  // The backend never clears the mark: after a capture whose answer was lost, every 400 keeps saying "do not pay again"
  // while the session stays pending
  it('reports paymentPending for a cart-changed 400 while the session carries the payment mark', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [
            {
              provider_id: 'pp_paypal_paypal',
              status: 'pending',
              data: { paypal_order_id: 'PP-1', status: 'APPROVED', payment_requested_at: '2026-12-20T10:00:00.000Z' },
            },
          ],
        },
      },
    });
    medusaFake.client.fetch.mockRejectedValue(
      Object.assign(
        new Error(
          'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
        ),
        { status: 400 },
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentPending');
  });

  // v0.3.0 cleared the mark with null; the backend still counts the key (hasAskedForMoney)
  it('reports paymentPending for a cart-changed 400 while the session carries the cleared mark of v0.3.0', async () => {
    medusaFake.store.cart.retrieve.mockResolvedValue({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [
            {
              provider_id: 'pp_paypal_paypal',
              status: 'pending',
              data: { paypal_order_id: 'PP-1', status: 'APPROVED', payment_requested_at: null },
            },
          ],
        },
      },
    });
    medusaFake.client.fetch.mockRejectedValue(
      Object.assign(
        new Error(
          'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
        ),
        { status: 400 },
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentPending');
  });

  describe('answers only the 400 with the stock text as soldOut', () => {
    beforeEach(() => {
      medusaFake.store.cart.retrieve.mockResolvedValue({
        cart: {
          id: 'cart_1',
          completed_at: null,
          payment_collection: {
            payment_sessions: [
              {
                provider_id: 'pp_paypal_paypal',
                status: 'pending',
                data: { paypal_order_id: 'PP-1', status: 'APPROVED' },
              },
            ],
          },
        },
      });
    });

    it.each([
      ['a 422 with the stock text', 422, `${NOT_ENOUGH_STOCK_TEXT} for item iitem_1`],
      ['a 400 with another text', 400, 'Cart is not valid'],
    ])('treats %s as a rejection while PayPal holds no money', async (_name, status, message) => {
      medusaFake.client.fetch.mockRejectedValue(Object.assign(new Error(message), { status }));

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentFailed');
    });

    it('rethrows a 500 with the stock text', async () => {
      const error = Object.assign(new Error(`${NOT_ENOUGH_STOCK_TEXT} for item iitem_1`), { status: 500 });
      medusaFake.client.fetch.mockRejectedValue(error);

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).rejects.toBe(error);
    });
  });
});

// Medusa gives this 400 no code, so the storefront matches its text; red when an upgrade changes it
describe('the stock text of @medusajs/inventory', () => {
  it('is still the one the storefront matches', () => {
    const dist = createRequire(import.meta.url).resolve('@medusajs/inventory/dist/services/inventory-module.js');
    expect(readFileSync(dist, 'utf8').includes(`\`${NOT_ENOUGH_STOCK_TEXT} for item `)).toBe(true);
  });
});
