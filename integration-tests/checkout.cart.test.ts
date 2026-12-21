import { addCompleteCartValidation } from '@bhofstaetter/medusa-paypal/paypal-checkout';
import { MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { updateRegionsWorkflow } from '@medusajs/medusa/core-flows';
import { expect, it } from 'vitest';

import { errorBody } from '../src/providers/paypal/_testing';
import { captureIntentCheckoutSuite } from './checkout-suite';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  first,
  loginAsAdmin,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { collectionId, completionBody, medusaErrorBody } from './http';
import { holdPaymentLinkLock } from './lock-holders';

const REFUSED_EMAIL = 'refused@example.com';

addCompleteCartValidation(({ cart }) => {
  if (z.looseObject({ email: z.unknown() }).parse(cart).email === REFUSED_EMAIL) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'The shop refuses this cart');
  }
});

captureIntentCheckoutSuite(({ api, getContainer, store }) => {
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
    expect([marked.status, collectionStatus.parse(marked.data).payment_collection.status]).toEqual([200, 'completed']);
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
    const changeAddressAfterSessionWasReadOutsideAnyLock = async () => {
      const cart = getContainer().resolve(Modules.CART);
      const { shipping_address } = await cart.retrieveCart(cartId, { relations: ['shipping_address'] });
      await cart.updateAddresses([{ id: shipping_address?.id ?? '', address_1: 'Other street 2' }]);
    };
    await changeAddressAfterSessionWasReadOutsideAnyLock();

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

  it('runs a shop validation added with addCompleteCartValidation before PayPal is charged', async () => {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    await api.post(`/store/carts/${cartId}`, { email: REFUSED_EMAIL }, { headers: store.headers });
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');

    const refused = await completeCart(api, store, cartId);

    expect([refused.status, medusaErrorBody.parse(refused.data).message]).toEqual([400, 'The shop refuses this cart']);
    expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).not.toContain(
      `POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`,
    );
  });
});
