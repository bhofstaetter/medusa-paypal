import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import {
  addToCartWorkflowId,
  batchLinksWorkflowId,
  createCartCreditLinesWorkflowId,
  dismissLinksWorkflowId,
  refreshPaymentCollectionForCartWorkflowId,
} from '@medusajs/medusa/core-flows';
import { expect, it } from 'vitest';

import { errorBody, stringContaining, stringMatching } from '../src/providers/paypal/_testing';
import { checkoutSuite } from './checkout-suite';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  SIGNED_HEADERS,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  first,
  loginAsAdmin,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { collectionId, idOnly, medusaErrorBody, orderBody } from './http';

checkoutSuite(({ api, getContainer, store }) => {
  // A cart whose capture answer was lost: the session carries the mark, so the held check and deletePayment ask PayPal
  async function markedCart() {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
    const { payment_collection: collection } = collectionId.parse(data);
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
      throw new TypeError('fetch failed');
    };
    expect((await completeCart(api, store, cartId)).status).toBe(500);
    const orderPath = `/v2/checkout/orders/${PAYPAL_ORDER_ID}`;
    const orderReads = () => paypal.calls.filter((call) => call.method === 'GET' && call.path === orderPath).length;
    const readsBefore = orderReads();
    const cartState = async () => {
      const { data: carts } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({
          entity: 'cart',
          fields: [
            'items.quantity',
            'payment_collection.amount',
            'payment_collection.payment_sessions.id',
            'payment_collection.payment_sessions.data',
          ],
          filters: { id: cartId },
        });
      const state: unknown = JSON.parse(JSON.stringify(first(z.array(z.unknown()).parse(carts))));
      return state;
    };
    const answerReadsAfter = (n: number, later: () => { status?: number; body: object }) => {
      paypal.routes[`GET ${orderPath}`] = () =>
        orderReads() > readsBefore + n ? later() : { body: paypal.orderBody() };
    };
    const post = async (route: string) => {
      const onCart = route.includes('/carts/');
      const path = route.slice('POST '.length).replace(':id', onCart ? cartId : collection.id);
      const headers = route.startsWith('POST /admin') ? await loginAsAdmin(api, getContainer()) : store.headers;
      const body = onCart ? { variant_id: store.variantId, quantity: 1 } : { provider_id: PAYPAL_PROVIDER_ID };
      return api.post(path, body, { headers, validateStatus: () => true });
    };
    return { paypal, cartId, orderReads, readsBefore, cartState, answerReadsAfter, post };
  }

  // Medusa deletes the old session inside create-payment-sessions or refresh-payment-collection; the code
  // PAYMENT_SESSION_ALREADY_PAID ends its delete step with the provider's error (delete-payment-sessions.js 2.24.1:11-15).
  // refresh-payment-collection raises the collection amount in parallel (refresh-payment-collection.js 2.24.1:114-116)
  // and keeps it, as its compensation reads no amount; the plugin sets it back before the answer, and the webhook places
  // the order fully paid
  it.each(['POST /store/payment-collections/:id/payment-sessions', 'POST /store/carts/:id/line-items'])(
    'answers %s with 400 payment_session_already_paid and changes nothing when a capture lands between the held check and the deletion',
    async (route) => {
      const { paypal, cartId, orderReads, readsBefore, cartState, answerReadsAfter, post } = await markedCart();
      const before = await cartState();
      answerReadsAfter(1, () => {
        paypal.captureWith('COMPLETED')();
        return { body: paypal.orderBody() };
      });

      const changed = await post(route);

      const { code, message } = medusaErrorBody.parse(changed.data);
      expect({
        answer: [changed.status, code, message],
        reads: orderReads() - readsBefore,
        cart: await cartState(),
      }).toEqual({
        answer: [
          400,
          'payment_session_already_paid',
          stringMatching(
            /^PayPal order ORDER1 holds capture \S+ \(COMPLETED\); this payment cannot be replaced while PayPal holds the money; do not pay again$/,
          ),
        ],
        reads: 2,
        cart: before,
      });

      const hook = await api.post('/hooks/payment/pp_paypal_paypal', paypal.captureEvent('WH-RACE'), {
        headers: SIGNED_HEADERS,
      });
      const placed = await eventually(async () => {
        const cart = await sessionsOfCart(getContainer(), cartId);
        return cart.order ? cart : undefined;
      });
      const headers = await loginAsAdmin(api, getContainer());
      const order = await api.get(`/admin/orders/${idOnly.parse(placed.order).id}?fields=payment_status`, {
        headers,
      });
      expect([
        hook.status,
        placed.payment_collection.status,
        orderBody.parse(order.data).order['payment_status'],
      ]).toEqual([200, 'completed', 'captured']);
    },
  );

  // The admin route has no held check of its own; on the store routes PayPal fails between the check and the delete.
  // The delete step skips the error, the next step fails the workflow (validate-deleted-payment-sessions.js 2.24.1:18-21)
  it.each([
    ['POST /admin/payment-collections/:id/payment-sessions', 0],
    ['POST /store/payment-collections/:id/payment-sessions', 1],
    ['POST /store/carts/:id/line-items', 1],
  ])(
    'keeps the marked session and changes nothing on %s when PayPal fails to answer deletePayment',
    async (route, checkReads) => {
      const { paypal, cartState, answerReadsAfter, post } = await markedCart();
      const before = await cartState();
      answerReadsAfter(checkReads, () => ({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));

      const changed = await post(route);

      const { code, message } = medusaErrorBody.parse(changed.data);
      const orderCreations = paypal.calls.filter(
        (call) => call.method === 'POST' && call.path === '/v2/checkout/orders',
      );
      expect({
        answer: [changed.status, code, message],
        cart: await cartState(),
        orderCreations: orderCreations.length,
      }).toEqual({
        answer: [500, undefined, 'Could not delete all payment sessions'],
        cart: before,
        orderCreations: 1,
      });
    },
  );

  // Cart workflows run through the admin run route skip the cart routes' held check; refresh deletes the sessions in
  // parallel with raising the collection amount (refresh-payment-collection.js 2.24.1:114-116). deletePayment refuses
  // while PayPal holds the money, but Medusa keeps the raised amount (measured: 110 -> 210 after add-to-cart).
  // create-cart-credit-lines deletes no session but would lower the cart total under the held collection, and the link
  // workflows would unlink the collection; either way the capture webhook could no longer complete the cart
  it.each([
    [
      addToCartWorkflowId,
      (cartId: string, variantId: string) => ({ cart_id: cartId, items: [{ variant_id: variantId, quantity: 1 }] }),
    ],
    [refreshPaymentCollectionForCartWorkflowId, (cartId: string) => ({ cart_id: cartId })],
    [
      createCartCreditLinesWorkflowId,
      (cartId: string) => [{ cart_id: cartId, amount: 10, reference: 'goodwill', reference_id: 'goodwill-1' }],
    ],
    // the generic link workflows would unlink the collection, and the capture webhook would find no cart to complete
    [
      dismissLinksWorkflowId,
      (cart_id: string, _variantId: string, payment_collection_id: string) => [
        { [Modules.CART]: { cart_id }, [Modules.PAYMENT]: { payment_collection_id } },
      ],
    ],
    [
      batchLinksWorkflowId,
      (cart_id: string, _variantId: string, payment_collection_id: string) => ({
        delete: [{ [Modules.CART]: { cart_id }, [Modules.PAYMENT]: { payment_collection_id } }],
      }),
    ],
  ])(
    'refuses to run %s through the admin run route and leaves the cart of a lost capture answer as it was',
    async (workflowId, inputOf) => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      const capture = paypal.captureWith('COMPLETED');
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
        capture();
        throw new TypeError('fetch failed');
      };
      expect((await completeCart(api, store, cartId)).status).toBe(500);
      const cartState = async () => {
        const { data } = await getContainer()
          .resolve(ContainerRegistrationKeys.QUERY)
          .graph({
            entity: 'cart',
            fields: [
              'total',
              'items.quantity',
              'payment_collection.amount',
              'payment_collection.payment_sessions.id',
              'payment_collection.payment_sessions.amount',
              'payment_collection.payment_sessions.data',
            ],
            filters: { id: cartId },
          });
        const state: unknown = JSON.parse(JSON.stringify(first(z.array(z.unknown()).parse(data))));
        return state;
      };
      const before = await cartState();

      const run = await api.post(
        `/admin/workflows-executions/${workflowId}/run`,
        { input: inputOf(cartId, store.variantId, collectionId.parse(before).payment_collection.id) },
        { headers: await loginAsAdmin(api, getContainer()), validateStatus: () => true },
      );

      expect([run.status, medusaErrorBody.parse(run.data).message]).toEqual([
        400,
        stringContaining(
          `The workflow ${workflowId} can change links or the carts, payment collections and payment sessions`,
        ),
      ]);
      expect(await cartState()).toEqual(before);
    },
  );
});
