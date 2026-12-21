import { Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { expect, it } from 'vitest';

import reconcilePayPalPaymentsJob from '../.medusa/server/src/jobs/reconcile-paypal-payments';
import { anyString, objectContaining } from '../src/providers/paypal/_testing';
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
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { collectionId, completionBody, medusaErrorBody } from './http';

const anyArray: unknown = expect.any(Array);

checkoutSuite(({ api, getContainer, store }) => {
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
      sessions: cart.payment_collection.payment_sessions.map((session) => [session.status, session.data['capture_id']]),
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
});
