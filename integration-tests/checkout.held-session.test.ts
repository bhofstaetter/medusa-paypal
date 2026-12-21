import { restoreCollectionAmountOfCart } from '@bhofstaetter/medusa-paypal/paypal-checkout';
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
import { captureIntentCheckoutSuite } from './checkout-suite';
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
import { recordedQueryOf } from './recorded-query';

captureIntentCheckoutSuite(({ api, getContainer, store }) => {
  async function cartWithLostCaptureAnswer() {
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

  // PAYMENT_SESSION_ALREADY_PAID ends Medusa's delete step with the provider's error (delete-payment-sessions.js 2.24.1:11-15)
  it.each(['POST /store/payment-collections/:id/payment-sessions', 'POST /store/carts/:id/line-items'])(
    'answers %s with 400 payment_session_already_paid and changes nothing when a capture lands between the held check and the deletion',
    async (route) => {
      const { paypal, cartId, orderReads, readsBefore, cartState, answerReadsAfter, post } =
        await cartWithLostCaptureAnswer();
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

  // Medusa's delete step skips the provider's error, the next step fails (validate-deleted-payment-sessions.js 2.24.1:18-21)
  it.each([
    ['POST /admin/payment-collections/:id/payment-sessions', 0],
    ['POST /store/payment-collections/:id/payment-sessions', 1],
    ['POST /store/carts/:id/line-items', 1],
  ])(
    'keeps the marked session and changes nothing on %s when PayPal fails to answer deletePayment',
    async (route, checkReads) => {
      const { paypal, cartState, answerReadsAfter, post } = await cartWithLostCaptureAnswer();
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

  // Medusa keeps the raised collection amount when deletePayment refuses (refresh-payment-collection.js 2.24.1:114-116)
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

  it('asks every read for the cart of the request only', async () => {
    const container = getContainer();
    const payment = container.resolve(Modules.PAYMENT);
    fakePayPal();
    const cartWithRaisedCollection = async () => {
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { id } = collectionId.parse(data).payment_collection;
      await payment.updatePaymentCollections(id, { amount: 210 });
      return { cartId, id };
    };
    const carts = [
      await cartWithRaisedCollection(),
      await cartWithRaisedCollection(),
      await cartWithRaisedCollection(),
    ];
    const [before, requested, after] = carts.map(({ id }) => id);
    const cartId = carts[1]?.cartId ?? '';
    const { query, requests } = recordedQueryOf(container);
    const deps = {
      query,
      locking: container.resolve(Modules.LOCKING),
      payment,
      logger: container.resolve(ContainerRegistrationKeys.LOGGER),
    };

    await restoreCollectionAmountOfCart(deps, cartId);

    const stored = await payment.listPaymentCollections({ id: carts.map(({ id }) => id) });
    expect(Object.fromEntries(stored.map(({ id, amount }) => [id, amount]))).toEqual({
      [String(before)]: 210,
      [String(requested)]: 110,
      [String(after)]: 210,
    });
    expect(requests.map((request) => ('filters' in request ? request.filters : undefined))).toEqual([
      { id: cartId },
      { id: cartId },
      { id: cartId },
    ]);
  });
});
