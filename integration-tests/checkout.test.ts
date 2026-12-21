import {
  addCompleteCartValidation,
  refundPaymentOfCanceledOrderWorkflow,
} from '@bhofstaetter/medusa-paypal/paypal-checkout';
import type { IEventBusModuleService, ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import {
  addToCartWorkflowId,
  batchLinksWorkflowId,
  createCartCreditLinesWorkflowId,
  dismissLinksWorkflowId,
  refreshPaymentCollectionForCartWorkflowId,
  updateRegionsWorkflow,
} from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { beforeEach, expect, it } from 'vitest';

import reconcilePayPalPaymentsJob from '../.medusa/server/src/jobs/reconcile-paypal-payments';
import {
  anyString,
  errorBody,
  objectContaining,
  stringContaining,
  stringMatching,
} from '../src/providers/paypal/_testing';
import type { Call } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  SIGNED_HEADERS,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  first,
  holdPaymentLinkLock,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import type { Store } from './helpers';
import { apiOf, completionBody, idOnly, medusaErrorBody, orderBody } from './http';

const REFUSED_EMAIL = 'refused@example.com';
const orderTransactions = z.array(
  z.object({
    transactions: z.array(z.object({ amount: z.unknown(), reference: z.unknown() }).nullable()).nullish(),
  }),
);
const collectionId = z.looseObject({ payment_collection: idOnly });
const anyArray: unknown = expect.any(Array);
const anyObject: unknown = expect.any(Object);
const anyDate: unknown = expect.any(Date);

function amountSent(call: Call | undefined) {
  const sent: unknown = JSON.parse(call?.body ?? '{}');
  return z.object({ amount: z.unknown() }).parse(sent).amount;
}

// Registered the way a shop does it, next to the plugin's own validate hook
addCompleteCartValidation(({ cart }) => {
  if (z.looseObject({ email: z.unknown() }).parse(cart).email === REFUSED_EMAIL) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'The shop refuses this cart');
  }
});

// PAYPAL_AUTO_CAPTURE unset: the example backend creates PayPal orders with intent CAPTURE
medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    let store: Store;

    beforeEach(async () => {
      store = await seedStore(getContainer());
    });

    it('places the order from the CAPTURE.COMPLETED webhook after a PENDING capture, without refunding', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      expect(session.data['paypal_checkout']).toEqual(objectContaining({ items: anyArray }));
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('PENDING');

      const pending = await completeCart(api, store, cartId);

      expect([pending.status, medusaErrorBody.parse(pending.data).message]).toEqual([
        400,
        `Session: ${session.id} was not authorized with the provider.`,
      ]);
      const afterPending = await sessionsOfCart(getContainer(), cartId);
      expect(afterPending.order).toBeUndefined();
      const pendingSession = first(afterPending.payment_collection.payment_sessions);
      expect(pendingSession.status).toBe('pending');
      expect(pendingSession.data).toMatchObject({
        session_id: session.id,
        paypal_order_id: PAYPAL_ORDER_ID,
        status: 'COMPLETED',
        capture_id: null,
        paypal_checkout: session.data['paypal_checkout'],
      });

      // payPalClientOf in the request scope (middleware) and in the job container, credentials from provider options
      const orderReads = () => paypal.calls.filter((call) => call.path === `/v2/checkout/orders/${PAYPAL_ORDER_ID}`);
      const readsBefore = orderReads().length;
      const change = await api.post(
        `/store/carts/${cartId}/line-items`,
        { variant_id: store.variantId, quantity: 1 },
        { headers: store.headers, validateStatus: () => true },
      );
      expect([change.status, medusaErrorBody.parse(change.data).message]).toEqual([
        400,
        'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again',
      ]);
      await reconcilePayPalPaymentsJob(getContainer());
      expect(orderReads().length).toBe(readsBefore + 2);

      paypal.state.payments = { captures: [paypal.capture()] };
      const event = paypal.captureEvent('WH-1');
      const hook = await api.post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });
      expect(hook.status).toBe(200);

      // The order link and completed_at come from one parallel step group, and the transactions, the orderCreated hook and a
      // refund by compensation follow. complete-cart holds the cart's lock to its last step or its compensation
      await eventually(async () => ((await sessionsOfCart(getContainer(), cartId)).order ? true : undefined));
      // acquire excludes on every locking provider (execute does not see the acquire of complete-cart on the Postgres one);
      // the Postgres provider throws instead of waiting while the lock is held, so try until it is free
      const locking = getContainer().resolve(Modules.LOCKING);
      const waiter = { ownerId: 'wait-for-complete-cart', expire: 20 };
      await eventually(() =>
        locking.acquire(cartId, waiter).then(
          () => true,
          () => undefined,
        ),
      );
      await locking.release(cartId, waiter);
      const placed = await sessionsOfCart(getContainer(), cartId);
      const { payment } = z
        .object({ payment: z.object({ captured_at: z.date().nullable(), refunds: z.array(z.unknown()) }) })
        .parse(first(placed.payment_collection.payment_sessions));
      expect(placed.completed_at).not.toBeNull();
      expect(payment.captured_at).not.toBeNull();
      expect(payment.refunds).toEqual([]);
      expect(paypal.calls.filter((call) => call.path.includes('/refund'))).toEqual([]);
    });

    it('locks the cart when the answer to the capture is lost, and the webhook places the order', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      const capture = paypal.captureWith('COMPLETED');
      // PayPal captures, but its answer never arrives
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
        capture();
        throw new TypeError('fetch failed');
      };

      const lost = await completeCart(api, store, cartId);

      expect([lost.status, medusaErrorBody.parse(lost.data).message]).toEqual([
        500,
        'PayPal authorize order failed: 0 NETWORK_ERROR',
      ]);
      const markedSession = first((await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions);
      expect([markedSession.status, markedSession.data['status']]).toEqual(['pending', 'PAYER_ACTION_REQUIRED']);
      expect(markedSession.data['payment_requested_at']).toEqual(anyString());
      const { paypal_checkout } = z
        .object({ paypal_checkout: z.object({ shipping_address: z.record(z.string(), z.unknown()) }) })
        .parse(markedSession.data);
      // a new shipping address would make the webhook's completion refuse the order and leave the money without one
      const change = await api.post(
        `/store/carts/${cartId}`,
        { shipping_address: { ...paypal_checkout.shipping_address, address_1: 'Other street 2' } },
        { headers: store.headers, validateStatus: () => true },
      );
      expect([change.status, medusaErrorBody.parse(change.data).code]).toEqual([400, 'paypal_payment_held']);

      const event = paypal.captureEvent('WH-2');
      const hook = await api.post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });
      expect(hook.status).toBe(200);
      const placed = await eventually(async () => {
        const cart = await sessionsOfCart(getContainer(), cartId);
        return cart.order ? cart : undefined;
      });
      const paidSession = first(placed.payment_collection.payment_sessions);
      expect([paidSession.status, paidSession.data['capture_id']]).toEqual(['authorized', 'CAP1']);
    });

    it('asks PayPal on every cart change after a capture whose answer was lost, and refuses once it landed', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
        throw new TypeError('fetch failed');
      };
      expect((await completeCart(api, store, cartId)).status).toBe(500);
      const orderReads = () => paypal.calls.filter((call) => call.path === `/v2/checkout/orders/${PAYPAL_ORDER_ID}`);
      const changeEmail = (email: string) =>
        api.post(`/store/carts/${cartId}`, { email }, { headers: store.headers, validateStatus: () => true });

      const readsBefore = orderReads().length;
      expect((await changeEmail('first@example.com')).status).toBe(200);
      expect(orderReads().length).toBe(readsBefore + 1);
      const kept = first((await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions);
      expect(kept.data['payment_requested_at']).toEqual(anyString());
      // the capture PayPal never answered lands after the first check
      paypal.captureWith('COMPLETED')();
      const refused = await changeEmail('second@example.com');
      expect({ status: refused.status, reads: orderReads().length - readsBefore }).toEqual({ status: 400, reads: 2 });
    });

    it('deletes no session while its capture runs at PayPal, when the buyer asks for a new session meanwhile', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { payment_collection: collection } = collectionId.parse(data);
      paypal.state.status = 'APPROVED';
      const capture = paypal.captureWith('COMPLETED');
      let captureStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        captureStarted = resolve;
      });
      const orderCreations = () =>
        paypal.calls.filter((call) => call.method === 'POST' && call.path === '/v2/checkout/orders').length;
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = async () => {
        const before = orderCreations();
        captureStarted?.();
        // Without a lock the new session replaces this one at once and creates its PayPal order; under Medusa's cart lock
        // it waits, and the capture ends after 1.5 s, well within the 5 s Medusa's create-payment-sessions waits
        await eventually(() => Promise.resolve(orderCreations() > before ? true : undefined), 1500).catch(() => false);
        return capture();
      };

      const completion = completeCart(api, store, cartId);
      await started;
      const replaced = await api.post(
        `/store/payment-collections/${collection.id}/payment-sessions`,
        { provider_id: PAYPAL_PROVIDER_ID },
        { headers: store.headers, validateStatus: () => true },
      );
      const completed = await completion;

      const captures = paypal.calls.filter((call) => call.path === `/v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`);
      const cart = await sessionsOfCart(getContainer(), cartId);
      expect({
        completed: [completed.status, completionBody.parse(completed.data).type],
        replaced: replaced.status,
        captures: captures.length,
        order: cart.order?.id,
        sessions: cart.payment_collection.payment_sessions.map((session) => [
          session.status,
          session.data['capture_id'],
        ]),
      }).toEqual({
        completed: [200, 'order'],
        replaced: 400,
        captures: 1,
        order: anyString(),
        sessions: [['authorized', 'CAP1']],
      });
    });

    // Medusa's client-data route writes the row mid-capture; the pin is that the mark is the same afterwards (what the
    // route puts into data is not read here)
    it('updates the session row on a client-data write while the capture runs at PayPal, and the mark is unchanged afterwards', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { payment_collection: collection } = collectionId.parse(data);
      paypal.state.status = 'APPROVED';
      let arrived: (() => void) | undefined;
      const atPayPal = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = async () => {
        arrived?.();
        await held;
        throw new TypeError('fetch failed');
      };
      const sessionNow = async () =>
        first((await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions);

      const completion = completeCart(api, store, cartId);
      await atPayPal;
      const before = await sessionNow();
      const written = await api.post(
        `/store/payment-collections/${collection.id}/payment-sessions/${session.id}`,
        { client_data: { note: 'written during the capture' } },
        { headers: store.headers, validateStatus: () => true },
      );
      const afterWrite = await sessionNow();
      release?.();
      const completed = await completion;
      const after = await sessionNow();

      expect({
        markedBefore: before.data['payment_requested_at'],
        written: written.status,
        rowUpdated: new Date(afterWrite.updated_at) > new Date(before.updated_at),
        completed: completed.status,
        mark: after.data['payment_requested_at'],
        client: after.data['client'],
      }).toEqual({
        markedBefore: anyString(),
        written: 200,
        rowUpdated: true,
        completed: 500,
        mark: before.data['payment_requested_at'],
        client: undefined,
      });
    });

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
      // reads after the first n answer with `later` (n = 1: the held check of the route reads first)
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

    // The plugin holds the cart id until answered; Medusa's createPaymentSessionsWorkflow skips its cart lock as a sub workflow
    it('marks the collection of a cart as paid while the plugin holds the cart lock', async () => {
      const container = getContainer();
      await updateRegionsWorkflow(container).run({
        input: {
          selector: { id: store.regionId },
          update: { payment_providers: [PAYPAL_PROVIDER_ID, 'pp_system_default'] },
        },
      });
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { payment_collection: collection } = collectionId.parse(data);
      const headers = await loginAsAdmin(api, container);

      const marked = await api.post(
        `/admin/payment-collections/${collection.id}/mark-as-paid`,
        // Medusa checks order_id only as a string (admin/payment-collections/validators.js:15, 2.24.1 and 2.25.0)
        { order_id: 'order_unused' },
        { headers, validateStatus: () => true },
      );

      const collectionStatus = z.looseObject({ payment_collection: z.looseObject({ status: z.string() }) });
      expect([marked.status, collectionStatus.parse(marked.data).payment_collection.status]).toEqual([
        200,
        'completed',
      ]);
    });

    it('marks the collection of a cart as paid only after the payment link workflow on it', async () => {
      const container = getContainer();
      await updateRegionsWorkflow(container).run({
        input: {
          selector: { id: store.regionId },
          update: { payment_providers: [PAYPAL_PROVIDER_ID, 'pp_system_default'] },
        },
      });
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { payment_collection: collection } = collectionId.parse(data);
      const headers = await loginAsAdmin(api, container);
      const release = await holdPaymentLinkLock(container, collection.id);
      let answered = false;
      const marked = api
        .post(
          `/admin/payment-collections/${collection.id}/mark-as-paid`,
          { order_id: 'order_unused' },
          { headers, validateStatus: () => true },
        )
        .finally(() => {
          answered = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 1000));
      const answeredWhileLocked = answered;
      await release();

      expect([answeredWhileLocked, (await marked).status]).toEqual([false, 200]);
    });

    // Medusa locks nothing for a collection without cart; the plugin's payment link workflows lock its plugin key
    it('starts a payment session on a collection without cart only after the payment link workflow on it', async () => {
      const container = getContainer();
      const collection = await container
        .resolve(Modules.PAYMENT)
        .createPaymentCollections({ currency_code: 'eur', amount: 20 });
      const headers = await loginAsAdmin(api, container);
      const release = await holdPaymentLinkLock(container, collection.id);
      let answered = false;
      const session = api
        .post(
          `/admin/payment-collections/${collection.id}/payment-sessions`,
          { provider_id: 'pp_system_default' },
          { headers },
        )
        .finally(() => {
          answered = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 1000));
      const answeredWhileLocked = answered;
      await release();

      expect([answeredWhileLocked, (await session).status]).toEqual([false, 200]);
    });

    it('changes the cart and switches the provider while PayPal is down, for a session that holds no money', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      for (const route of [`GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`, 'POST /v2/checkout/orders']) {
        paypal.routes[route] = { status: 503, body: errorBody('SERVICE_UNAVAILABLE') };
      }
      await updateRegionsWorkflow(getContainer()).run({
        input: {
          selector: { id: store.regionId },
          update: { payment_providers: [PAYPAL_PROVIDER_ID, 'pp_system_default'] },
        },
      });
      const callsBefore = paypal.calls.length;

      const changed = await api.post(
        `/store/carts/${cartId}/line-items`,
        { variant_id: store.variantId, quantity: 1 },
        { headers: store.headers, validateStatus: () => true },
      );
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const { payment_collection: collection } = collectionId.parse(data);
      const switched = await api.post(
        `/store/payment-collections/${collection.id}/payment-sessions`,
        { provider_id: 'pp_system_default' },
        { headers: store.headers, validateStatus: () => true },
      );

      expect({
        changed: changed.status,
        switched: switched.status,
        providers: z
          .looseObject({
            payment_collection: z.looseObject({
              payment_sessions: z.array(z.looseObject({ provider_id: z.string() })),
            }),
          })
          .parse(switched.data)
          .payment_collection.payment_sessions.map((session) => session.provider_id),
        paypalCalls: paypal.calls.slice(callsBefore),
      }).toEqual({ changed: 200, switched: 200, providers: ['pp_system_default'], paypalCalls: [] });
    });

    it('refuses to complete a cart whose shipping address no longer matches the PayPal session', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      // The session's details were read outside any lock, before the address changed
      const cart = getContainer().resolve(Modules.CART);
      const { shipping_address } = await cart.retrieveCart(cartId, { relations: ['shipping_address'] });
      await cart.updateAddresses([{ id: shipping_address?.id ?? '', address_1: 'Other street 2' }]);

      const refused = await completeCart(api, store, cartId);

      expect([refused.status, medusaErrorBody.parse(refused.data).message]).toEqual([
        400,
        `PayPal payment session ${session.id}: the shipping address changed after PayPal approval; start a new payment`,
      ]);
      expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).not.toContain(
        `POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`,
      );
    });

    it('keeps the cart open while the buyer has not approved, and completes it after approval', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');

      const early = await completeCart(api, store, cartId);

      expect([early.status, medusaErrorBody.parse(early.data).message]).toEqual([
        400,
        `Session: ${session.id} was not authorized with the provider.`,
      ]);
      const afterEarly = await sessionsOfCart(getContainer(), cartId);
      expect(first(afterEarly.payment_collection.payment_sessions).data['paypal_checkout']).toEqual(
        session.data['paypal_checkout'],
      );
      expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).not.toContain(
        `POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`,
      );

      paypal.state.status = 'APPROVED';
      const completed = await completeCart(api, store, cartId);

      expect([completed.status, completionBody.parse(completed.data).type]).toEqual([200, 'order']);
    });

    it('captures on completion and refunds partially through the admin refund route', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const completed = await completeCart(api, store, cartId, { paypal_funding_source: 'card' });
      expect(completionBody.parse(completed.data).type).toBe('order');
      const payment = await paymentOfCart(getContainer(), cartId);
      expect([payment.captured_at, payment.data['capture_id']]).toEqual([anyDate, 'CAP1']);
      // the button the buyer clicked, sent along with the completion, arrives in the payment data
      expect(payment.data['funding_source']).toBe('card');
      const paidSession = first((await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions);
      expect(paidSession.data).toMatchObject({ funding_source: 'card', paypal_checkout: anyObject });
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;

      const refunded = await api.post(
        `/admin/payments/${payment.id}/refund`,
        { amount: 30 },
        { headers: await loginAsAdmin(api, getContainer()) },
      );

      expect(refunded.status).toBe(200);
      const refundCall = paypal.calls.find((call) => call.path === '/v2/payments/captures/CAP1/refund');
      expect(amountSent(refundCall)).toEqual({ value: '30.00', currency_code: 'EUR' });
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([30]);
      expect(after.data['paypal_refund_ids']).toEqual(['REF1']);
    });

    // A captured PayPal payment of an order canceled without the refund of the cancel route, as when that refund failed;
    // collects the payment.refunded events until the test ends
    async function canceledOrderPayment(onTestFinished: (fn: () => void) => void) {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const placed = await completeCart(api, store, cartId);
      const orderId = orderBody.parse(placed.data).order.id;
      const payment = await paymentOfCart(getContainer(), cartId);
      await getContainer().resolve(Modules.ORDER).cancel(orderId);
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      const refundedEvents: unknown[] = [];
      const eventBus = getContainer().resolve<IEventBusModuleService>(Modules.EVENT_BUS);
      const subscriber = (event: { data: unknown }) => Promise.resolve(void refundedEvents.push(event.data));
      const context = { subscriberId: `test-payment-refunded-${orderId}` };
      eventBus.subscribe('payment.refunded', subscriber, context);
      onTestFinished(() => eventBus.unsubscribe('payment.refunded', subscriber, context));
      const refundCalls = () => paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
      const refundTransactions = async () => {
        const { data } = await getContainer()
          .resolve(ContainerRegistrationKeys.QUERY)
          .graph({
            entity: 'order',
            fields: ['transactions.amount', 'transactions.reference'],
            filters: { id: orderId },
          });
        return orderTransactions
          .parse(data)[0]
          ?.transactions?.filter((trx) => trx?.reference === 'refund')
          .map((trx) => Number(trx?.amount));
      };
      // the event bus delivers after the workflow; a second event would come as late as the first
      const eventsSettled = async () => {
        await eventually(() => Promise.resolve(refundedEvents.length > 0 ? true : undefined));
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return refundedEvents;
      };
      return { payment, orderId, refundCalls, refundTransactions, eventsSettled };
    }

    async function refuseOrderTransactionBookings(onTestFinished: (fn: () => Promise<void>) => void) {
      const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION);
      await pg.raw(
        "create function refuse_booking() returns trigger language plpgsql as $$ begin raise exception 'database gone'; end $$",
      );
      await pg.raw(
        'create trigger refuse_booking before insert on order_transaction for each statement execute function refuse_booking()',
      );
      const lift = async () => {
        await pg.raw('drop trigger if exists refuse_booking on order_transaction');
        await pg.raw('drop function if exists refuse_booking()');
      };
      onTestFinished(lift);
      return lift;
    }

    it('refunds the PayPal capture of a canceled order through the admin refund route, which Medusa refuses, once per idempotency key', async ({
      onTestFinished,
    }) => {
      const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
      const headers = await loginAsAdmin(api, getContainer());
      const body = { amount: 30, note: 'canceled', idempotency_key: 'refund-canceled-1' };

      const refunded = await api.post(`/admin/payments/${payment.id}/refund?fields=id,refunds.amount`, body, {
        headers,
      });
      const replayed = await api.post(`/admin/payments/${payment.id}/refund`, body, { headers });

      // body and query as Medusa's validators left them in req.validatedBody and req.queryConfig
      expect([refunded.status, refunded.data, replayed.status]).toEqual([
        200,
        { payment: { id: payment.id, refunds: [objectContaining({ amount: 30 })] } },
        200,
      ]);
      expect(refundCalls().map(amountSent)).toEqual([{ value: '30.00', currency_code: 'EUR' }]);
      expect(await refundTransactions()).toEqual([-30]);
      // as refundPaymentWorkflow does for an order that is not canceled: once, not for the replay
      expect(await eventsSettled()).toEqual([{ id: payment.id }]);
    });

    it('fires payment.refunded on the retry that books a refund whose first run failed after PayPal refunded', async ({
      onTestFinished,
    }) => {
      const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
      const allowBookings = await refuseOrderTransactionBookings(onTestFinished);
      const input = { payment_id: payment.id, amount: 30, idempotency_key: 'reconcile-REF1' };

      const failed = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input, throwOnError: false });
      await allowBookings();
      const retried = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input, throwOnError: false });

      expect([failed.errors.length > 0, retried.errors]).toEqual([true, []]);
      expect(refundCalls()).toHaveLength(1);
      expect(await refundTransactions()).toEqual([-30]);
      expect(await eventsSettled()).toEqual([{ id: payment.id }]);
    });

    // a replay is a run whose refund was already booked: other refunds of the payment, with or without a key, are not
    async function bookTwoRefunds(keys: (string | undefined)[], onTestFinished: (fn: () => void) => void) {
      const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);

      for (const idempotency_key of keys) {
        const input = { payment_id: payment.id, amount: 30, ...(idempotency_key && { idempotency_key }) };
        // oxlint-disable-next-line no-await-in-loop -- the second refund meets the booking of the first
        await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input });
      }

      return {
        refunds: refundCalls().length,
        booked: await refundTransactions(),
        announced: await eventsSettled(),
        payment: payment.id,
      };
    }

    // a replay is a run whose refund was already booked: other refunds of the payment, with or without a key, are not
    it('books and announces every refund of a canceled order made with different keys', async ({ onTestFinished }) => {
      const result = await bookTwoRefunds(['key-a', 'key-b'], onTestFinished);

      expect(result).toEqual({
        refunds: 2,
        booked: [-30, -30],
        announced: [{ id: result.payment }, { id: result.payment }],
        payment: anyString(),
      });
    });

    it('books and announces every refund of a canceled order made without keys', async ({ onTestFinished }) => {
      const result = await bookTwoRefunds([undefined, undefined], onTestFinished);

      expect(result).toEqual({
        refunds: 2,
        booked: [-30, -30],
        announced: [{ id: result.payment }, { id: result.payment }],
        payment: anyString(),
      });
    });

    it('fires payment.refunded on the retry of a refund although another refund of the order is booked', async ({
      onTestFinished,
    }) => {
      const { payment, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
      const run = (idempotency_key: string) =>
        refundPaymentOfCanceledOrderWorkflow(getContainer()).run({
          input: { payment_id: payment.id, amount: 30, idempotency_key },
          throwOnError: false,
        });
      await run('key-a');
      const allowBookings = await refuseOrderTransactionBookings(onTestFinished);

      const failed = await run('key-b');
      await allowBookings();
      const retried = await run('key-b');

      expect([failed.errors.length > 0, retried.errors]).toEqual([true, []]);
      expect(await refundTransactions()).toEqual([-30, -30]);
      expect(await eventsSettled()).toEqual([{ id: payment.id }, { id: payment.id }]);
    });

    // The workflow is exported: a payment whose collection belongs to no order is refunded and nothing is booked
    it('refunds and announces a payment whose collection belongs to no order', async ({ onTestFinished }) => {
      const { payment, orderId, refundCalls, refundTransactions, eventsSettled } =
        await canceledOrderPayment(onTestFinished);
      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'payment', fields: ['payment_collection_id'], filters: { id: payment.id } });
      await getContainer()
        .resolve(ContainerRegistrationKeys.LINK)
        .dismiss({
          [Modules.ORDER]: { order_id: orderId },
          [Modules.PAYMENT]: {
            payment_collection_id: first(z.array(z.object({ payment_collection_id: z.string() })).parse(data))
              .payment_collection_id,
          },
        });

      const { errors } = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({
        input: { payment_id: payment.id, amount: 30, idempotency_key: 'orderless-1' },
        throwOnError: false,
      });

      expect(errors).toEqual([]);
      expect(refundCalls()).toHaveLength(1);
      expect(await refundTransactions()).toEqual([]);
      expect(await eventsSettled()).toEqual([{ id: payment.id }]);
    });

    it.each([
      ['in full', 0],
      ['for the rest after a partial refund', 30],
    ])('refunds the PayPal capture %s when the admin cancels the order', async (_name, alreadyRefunded) => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      // the recorded refund carries the id REF1; every refund gets an id of its own, as at PayPal
      let refunds = 0;
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = (call) => {
        const answer = paypal.refundAnswer(call);
        refunds += 1;
        return { ...answer, body: { ...answer.body, id: `REF${refunds}` } };
      };
      const placed = await completeCart(api, store, cartId);
      const payment = await paymentOfCart(getContainer(), cartId);
      const { order: placedOrder } = orderBody.parse(placed.data);
      const total = Number(placedOrder['total']);
      expect(Number(payment.captured_at ? payment.data['amount'] : 0)).toBe(total);
      const headers = await loginAsAdmin(api, getContainer());
      if (alreadyRefunded > 0) {
        await api.post(`/admin/payments/${payment.id}/refund`, { amount: alreadyRefunded }, { headers });
      }

      const canceled = await api.post(`/admin/orders/${placedOrder.id}/cancel`, {}, { headers });

      expect(canceled.status).toBe(200);
      const refundCalls = paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
      const amounts = [...(alreadyRefunded > 0 ? [alreadyRefunded] : []), total - alreadyRefunded];
      expect(refundCalls.map(amountSent)).toEqual(
        amounts.map((amount) => ({ value: amount.toFixed(2), currency_code: 'EUR' })),
      );
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual(amounts);
      expect(after.data['paypal_refund_ids']).toEqual(amounts.map((_amount, index) => `REF${index + 1}`));
    });

    it('refunds the whole captured amount through the admin refund route and refuses a second refund', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      await completeCart(api, store, cartId);
      const payment = await paymentOfCart(getContainer(), cartId);
      const total = Number(payment.data['amount']);
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      const headers = await loginAsAdmin(api, getContainer());

      const refunded = await api.post(`/admin/payments/${payment.id}/refund`, { amount: total }, { headers });

      expect(refunded.status).toBe(200);
      const refundCalls = () => paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
      expect(refundCalls().map(amountSent)).toEqual([{ value: total.toFixed(2), currency_code: 'EUR' }]);
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([total]);

      const second = await api.post(
        `/admin/payments/${payment.id}/refund`,
        { amount: 1 },
        { headers, validateStatus: () => true },
      );

      expect(second.status).toBe(400);
      expect(refundCalls()).toHaveLength(1);
      // Medusa's route threw and its error handler answered: the refund lock is free again, not held until its ttl
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      const key = `payment-refund:${payment.id}`;
      await eventually(
        () =>
          locking.acquire(key, { ownerId: 'next-refund', expire: 5 }).then(
            () => true,
            () => undefined,
          ),
        2000,
      );
      await locking.release(key, { ownerId: 'next-refund' });
    });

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

    it('runs a shop validation added with addCompleteCartValidation before PayPal is charged', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      await api.post(`/store/carts/${cartId}`, { email: REFUSED_EMAIL }, { headers: store.headers });
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');

      const refused = await completeCart(api, store, cartId);

      expect([refused.status, medusaErrorBody.parse(refused.data).message]).toEqual([
        400,
        'The shop refuses this cart',
      ]);
      expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).not.toContain(
        `POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`,
      );
    });
  },
});
