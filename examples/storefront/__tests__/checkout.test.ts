import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { FetchError } from '@medusajs/js-sdk';
import { isNotFound } from '@tanstack/react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { completePayPalCheckout, getPayPalCheckout, startPayPalPayment } from '../checkout';
import {
  answer,
  CART,
  COMPLETE,
  completeRequests,
  json,
  refusal,
  sessionStarts,
  startedSession,
} from './_medusa-backend';

const NOT_ENOUGH_STOCK_TEXT = 'Not enough stock available';

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: createServerFn ist der Aufruf vom Browser an den Server
vi.mock('@tanstack/react-start', () => import('./_server-fn'));

const cartAnswers = (body: unknown) => answer(CART, json(body));
const completeAnswers = (order: unknown) => answer(COMPLETE, json(order));

const sessionData = { paypal_order_id: 'PP-1', intent: 'CAPTURE' as const };

function sessionWith(data: unknown) {
  sessionStarts(startedSession(data));
}

describe('getPayPalCheckout', () => {
  it('answers not found without a cart', async () => {
    answer(CART, refusal(404, 'gone'));

    await expect(getPayPalCheckout()).rejects.toSatisfy(isNotFound);
  });

  it('answers not found for a completed cart that has no order', async () => {
    cartAnswers({
      cart: { id: 'cart_1', completed_at: '2026-12-19T10:00:00Z' },
    });
    answer(COMPLETE, refusal(400, 'expired'));

    await expect(getPayPalCheckout()).rejects.toSatisfy(isNotFound);
  });
});

describe('startPayPalPayment', () => {
  beforeEach(() => {
    cartAnswers({ cart: { id: 'cart_1', completed_at: null } });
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

  it.each([
    'http://www.paypal.com/checkoutnow?token=PP-1',
    'javascript:alert(1)',
    'xhttps://www.paypal.com/checkoutnow?token=PP-1',
    'httpsx://www.paypal.com/checkoutnow?token=PP-1',
  ])(
    "throws when approve_url, a link the browser follows, is not https like PayPal's own (%j)",
    async (approve_url) => {
      sessionWith({ ...sessionData, approve_url });

      await expect(startPayPalPayment()).rejects.toThrow('Invalid URL');
    },
  );

  it.each(['paypal_payment_held', 'payment_session_already_paid'])(
    'returns paymentHeld when the backend refuses a new session with 400 %s',
    async (code) => {
      sessionStarts(refusal(400, 'refused', code));

      await expect(startPayPalPayment()).resolves.toBe('paymentHeld');
    },
  );

  it.each([
    [500, undefined],
    [400, undefined],
    [500, 'paypal_payment_held'],
  ])(
    'rethrows a refusal with status %s and code %s: unclear, not held, like a failed PayPal read in deletePayment',
    async (status, code) => {
      sessionStarts(refusal(status, 'refused', code));

      await expect(startPayPalPayment()).rejects.toEqual(new FetchError('refused', '', status, code));
    },
  );
});

describe('completePayPalCheckout', () => {
  beforeEach(() => {
    cartAnswers({
      cart: {
        id: 'cart_1',
        completed_at: null,
        payment_collection: {
          payment_sessions: [{ provider_id: 'pp_paypal_paypal', status: 'pending', data: { paypal_order_id: 'PP-1' } }],
        },
      },
    });
    completeAnswers({ type: 'order', order: { id: 'order_1' } });
  });

  it('completes the cart when the approved PayPal order is the one of its session', async () => {
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toEqual({ orderId: 'order_1' });
    expect(completeRequests()).toEqual([{ route: COMPLETE, body: {} }]);
  });

  it('reports the placed order whatever the fields it does not read hold', async () => {
    completeAnswers({ type: 'order', order: { id: 'order_1', total: null, items: 'none' }, error: 'ignored' });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toEqual({ orderId: 'order_1' });
  });

  it.each([
    ['APPROVED', 'paymentFailed'],
    ['COMPLETED', 'paymentPending'],
  ])(
    'asks the session, here %s at PayPal, when Medusa answers 200 with the cart instead of an order',
    async (status, outcome) => {
      const session = {
        provider_id: 'pp_paypal_paypal',
        status: 'pending',
        data: { paypal_order_id: 'PP-1', status },
      };
      cartAnswers({ cart: { id: 'cart_1', completed_at: null, payment_collection: { payment_sessions: [session] } } });
      const error = { message: 'declined', name: 'Error', type: 'payment_authorization_error' };
      completeAnswers({ type: 'cart', cart: null, error });

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe(outcome);
    },
  );

  it.each([[{ type: 'order', order: {} }], [{ order: { id: 'order_1' } }]])(
    'throws for the unreadable completion %j instead of reporting an order',
    async (completion) => {
      completeAnswers(completion);

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).rejects.toThrow('invalid');
    },
  );

  it('completes nothing when the approved PayPal order, any token of a return URL, is not the one of the session', async () => {
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-OTHER' } })).resolves.toBe('sessionReplaced');
    expect(completeRequests()).toEqual([]);
  });

  it.each([[undefined], [{}]])('completes nothing when the cart has the payment collection %j', async (collection) => {
    cartAnswers({
      cart: { id: 'cart_1', completed_at: null, payment_collection: collection },
    });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('sessionReplaced');
    expect(completeRequests()).toEqual([]);
  });

  it('completes nothing when the cart has no PayPal session', async () => {
    cartAnswers({
      cart: { id: 'cart_1', completed_at: null, payment_collection: { payment_sessions: [] } },
    });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('sessionReplaced');
    expect(completeRequests()).toEqual([]);
  });

  it('reports no order of an old completed cart in this browser for another PayPal order, paid elsewhere', async () => {
    cartAnswers({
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
    completeAnswers({ type: 'order', order: { id: 'order_old' } });

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-OTHER' } })).resolves.toBe('sessionReplaced');
    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toEqual({
      orderId: 'order_old',
    });
    expect(completeRequests()).toEqual([{ route: COMPLETE, body: undefined }]);
  });

  it("reports soldOut for the 400 of Medusa's inventory check while PayPal holds no money", async () => {
    cartAnswers({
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
    answer(COMPLETE, refusal(400, `${NOT_ENOUGH_STOCK_TEXT} for item iitem_1 at location sloc_1`));

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('soldOut');
  });

  it('reports cartChanged for the 400 of the shipping address check while PayPal holds no money', async () => {
    cartAnswers({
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
    answer(
      COMPLETE,
      refusal(
        400,
        'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('cartChanged');
  });

  it('reports paymentPending for a cart-changed 400 while the session carries the payment mark', async () => {
    cartAnswers({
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
    answer(
      COMPLETE,
      refusal(
        400,
        'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentPending');
  });

  it('reports paymentPending for a cart-changed 400 while the session carries the mark v0.3.0 cleared with null, which the backend still counts', async () => {
    cartAnswers({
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
    answer(
      COMPLETE,
      refusal(
        400,
        'PayPal payment session ps_1: the shipping address changed after PayPal approval; start a new payment',
      ),
    );

    await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentPending');
  });

  describe('answers only the 400 with the stock text as soldOut', () => {
    beforeEach(() => {
      cartAnswers({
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
      answer(COMPLETE, refusal(status, message));

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).resolves.toBe('paymentFailed');
    });

    it('rethrows a 500 with the stock text', async () => {
      answer(COMPLETE, refusal(500, `${NOT_ENOUGH_STOCK_TEXT} for item iitem_1`));

      await expect(completePayPalCheckout({ data: { paypalOrderId: 'PP-1' } })).rejects.toEqual(
        new FetchError(`${NOT_ENOUGH_STOCK_TEXT} for item iitem_1`, '', 500),
      );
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
