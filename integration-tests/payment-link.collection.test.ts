import type { ILockingModule, IPaymentModuleService } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { capturePaymentWorkflowId, createOrderPaymentCollectionWorkflow } from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { stringContaining } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  loginAsAdmin,
  loginAsCustomer,
  seedStore,
  startPayPalSession,
} from './helpers';
import { apiOf, idOnly, medusaErrorBody, orderBody, paymentCollectionBody, paymentLinkBody } from './http';

const rejected = z.object({ response: z.object({ status: z.number(), data: z.unknown() }) });
const answerOf = (error: unknown) => rejected.parse(error).response;
const orderCollections = z.array(z.looseObject({ payment_collections: z.array(idOnly.nullable()).nullish() }));
const draftOrderBody = z.looseObject({ draft_order: idOnly });
const cartCollection = z.looseObject({ cart: z.looseObject({ payment_collection: z.unknown() }) });

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    async function orderWithForeignSession(statusFromAsyncProviderWebhook?: PaymentSessionStatus) {
      const container = getContainer();
      const store = await seedStore(container);
      const customer = await loginAsCustomer(api, store);
      const checkout = fakePayPal();
      const cartId = await createCart(api, store, customer);
      await startPayPalSession(api, store, cartId);
      checkout.state.status = 'APPROVED';
      checkout.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = checkout.captureWith('COMPLETED');
      const { data: placed } = await completeCart(api, store, cartId);
      const orderId = orderBody.parse(placed).order.id;
      const {
        result: [collection],
      } = await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: orderId, amount: 20 } });
      const collectionId = collection?.id ?? '';
      const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
      const sessionOfStorefrontWithOtherProvider = await payment.createPaymentSession(collectionId, {
        provider_id: 'pp_system_default',
        currency_code: 'eur',
        amount: 20,
        data: {},
      });
      if (statusFromAsyncProviderWebhook) {
        await payment.updatePaymentSession({
          id: sessionOfStorefrontWithOtherProvider.id,
          currency_code: 'eur',
          amount: 20,
          data: {},
          status: statusFromAsyncProviderWebhook,
        });
      }
      const created = await api
        .post('/admin/payment-links', { order_id: orderId }, { headers: await loginAsAdmin(api, container) })
        .catch(answerOf);
      const sessions = await payment.listPaymentSessions({ payment_collection_id: collectionId });
      const [stored] = await payment.listPaymentCollections({ id: collectionId });
      return { created, collectionId, sessions, stored };
    }

    async function issuedPaymentLink() {
      const container = getContainer();
      const store = await seedStore(container);
      const checkout = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      checkout.state.status = 'APPROVED';
      checkout.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = checkout.captureWith('COMPLETED');
      const { data: placed } = await completeCart(api, store, cartId);
      const orderId = orderBody.parse(placed).order.id;
      await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: orderId, amount: 20 } });
      const headers = await loginAsAdmin(api, container);
      const { data } = await api.post('/admin/payment-links', { order_id: orderId }, { headers });
      const { payment_link: paymentLink } = paymentLinkBody.parse(data);
      const collectionId = paymentLink.payment_collection_id;
      const token = new URL(paymentLink.url).hash.replace('#token=', '');
      return { store, headers, collectionId, token, orderId };
    }

    async function paymentLinkWithStartedPayPalPayment() {
      const link = await issuedPaymentLink();
      const paypal = fakePayPal();
      await api.post(
        `/store/payment-links/${link.collectionId}/paypal`,
        { token: link.token },
        { headers: link.store.headers },
      );
      paypal.state.status = 'APPROVED';
      const payment = getContainer().resolve<IPaymentModuleService>(Modules.PAYMENT);
      const [session] = await payment.listPaymentSessions({ payment_collection_id: link.collectionId });
      return { ...link, paypal, payment, session: session ?? { id: '' } };
    }

    async function collectionIdsOfOrder(orderId: string) {
      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'order', fields: ['payment_collections.id'], filters: { id: orderId } });
      const [order] = orderCollections.parse(data);
      return (order?.payment_collections ?? []).map((collection) => collection?.id);
    }

    it('refuses to delete a payment-link collection while PayPal holds the money of a capture whose answer was lost, which Medusa would unlink from its order unchecked', async () => {
      const { store, headers, collectionId, token, orderId, paypal } = await paymentLinkWithStartedPayPalPayment();
      const capture = paypal.captureWith('COMPLETED');
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
        capture();
        throw new TypeError('fetch failed');
      };
      const lost = await api.post(
        `/store/payment-links/${collectionId}/complete`,
        { token },
        { headers: store.headers, validateStatus: () => true },
      );

      const deleted = await api.delete(`/admin/payment-collections/${collectionId}`, {
        headers,
        validateStatus: () => true,
      });

      expect([lost.status, deleted.status, deleted.data]).toEqual([
        500,
        400,
        {
          type: 'not_allowed',
          code: 'paypal_payment_held',
          message:
            'PayPal already holds a payment for this payment collection, so it cannot be deleted. Wait until Medusa records the payment (the buyer completes the payment link again or PayPal sends its webhook)',
        },
      ]);
      expect(await collectionIdsOfOrder(orderId)).toContain(collectionId);
    });

    it('refuses to create a payment collection through the admin route', async () => {
      const refused = await api.post(
        '/admin/payment-collections',
        { order_id: 'order_1', amount: 10 },
        { headers: await loginAsAdmin(api, getContainer()), validateStatus: () => true },
      );

      expect([refused.status, medusaErrorBody.parse(refused.data).message]).toEqual([
        400,
        'POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment',
      ]);
    });

    it('deletes an unpaid payment-link collection only after the completion of the link has released its lock', async () => {
      const { headers, collectionId, orderId } = await issuedPaymentLink();
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      const key = `paypal:payment-collection:${collectionId}`;
      await locking.acquire(key, { ownerId: 'completion', expire: 60 });

      const deleting = api.delete(`/admin/payment-collections/${collectionId}`, {
        headers,
        validateStatus: () => true,
      });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const whileLocked = await collectionIdsOfOrder(orderId);
      await locking.release(key, { ownerId: 'completion' });
      const deleted = await deleting;

      expect([whileLocked.includes(collectionId), deleted.status]).toEqual([true, 200]);
      expect(await collectionIdsOfOrder(orderId)).not.toContain(collectionId);
    });

    it('refuses to authorize the PayPal session of a payment link through the admin order route, as PayPal never reports pending_authorization', async () => {
      const { headers, orderId, paypal, session } = await paymentLinkWithStartedPayPalPayment();
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const callsBefore = paypal.calls.length;

      const answer = await api.post(
        `/admin/orders/${orderId}/payment-sessions/authorize`,
        { payment_session_id: session.id },
        { headers, validateStatus: () => true },
      );

      expect([answer.status, medusaErrorBody.parse(answer.data).message]).toEqual([
        400,
        `Payment session ${session.id} is not in pending_authorization status`,
      ]);
      expect(paypal.calls.slice(callsBefore)).toEqual([]);
    });

    it('leaves the PayPal session of a payment link as it is when the store route sets client data, and does not ask PayPal', async () => {
      const { store, collectionId, paypal, payment, session } = await paymentLinkWithStartedPayPalPayment();
      const [before] = await payment.listPaymentSessions({ id: session.id });
      const callsBefore = paypal.calls.length;

      const answer = await api.post(
        `/store/payment-collections/${collectionId}/payment-sessions/${session.id}`,
        { client_data: { paypal_order_id: 'OTHER', amount: '0.01' } },
        { headers: store.headers, validateStatus: () => true },
      );

      const [after] = await payment.listPaymentSessions({ id: session.id });
      expect(answer.status).toBe(200);
      expect([after?.status, after?.amount, after?.data]).toEqual([before?.status, before?.amount, before?.data]);
      expect(paypal.calls.slice(callsBefore)).toEqual([]);
    });

    it.each(['success', 'failure'])(
      'refuses to set a step %s in a workflow that moves PayPal money, which Medusa allows for every running step',
      async (outcome) => {
        const headers = await loginAsAdmin(api, getContainer());

        const answer = await api.post(
          `/admin/workflows-executions/${capturePaymentWorkflowId}/steps/${outcome}`,
          { transaction_id: 'trx_1', step_id: 'capture-payment' },
          { headers, validateStatus: () => true },
        );

        expect([answer.status, medusaErrorBody.parse(answer.data).message]).toEqual([
          400,
          stringContaining('can capture or refund a PayPal payment without the plugin'),
        ]);
      },
    );

    it('hides a payment-link token on the collection of a cart from store cart responses', async () => {
      const store = await seedStore(getContainer());
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      const collectionId = paymentCollectionBody.parse(data).payment_collection.id;
      await getContainer()
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .updatePaymentCollections(collectionId, { metadata: { payment_link_token: 'secret-token' } });

      const cart = await api.get(`/store/carts/${cartId}`, { headers: store.headers });

      expect(cartCollection.parse(cart.data).cart.payment_collection).toMatchObject({ id: collectionId, metadata: {} });
      expect(JSON.stringify(cart.data)).not.toContain('secret-token');
    });

    it('answers a payment link that PayPal declines with 422 and asks for a new payment', async () => {
      const { store, collectionId, token } = await issuedPaymentLink();
      const paypal = fakePayPal();
      await api.post(`/store/payment-links/${collectionId}/paypal`, { token }, { headers: store.headers });
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('DECLINED');

      const declined = await api
        .post(`/store/payment-links/${collectionId}/complete`, { token }, { headers: store.headers })
        .catch(answerOf);

      expect([declined.status, medusaErrorBody.parse(declined.data).message]).toEqual([
        422,
        'PayPal declined the payment; start a new payment',
      ]);
    });

    it('creates no payment link for a draft order and shows no link page for one, as deleting the draft would leave a paid link without an order', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const headers = await loginAsAdmin(api, container);
      const { data } = await api.post(
        '/admin/draft-orders',
        {
          email: 'erika@example.com',
          region_id: store.regionId,
          items: [{ variant_id: store.variantId, quantity: 1 }],
        },
        { headers },
      );
      const draftId = draftOrderBody.parse(data).draft_order.id;
      const {
        result: [collection],
      } = await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: draftId, amount: 20 } });

      const created = await api.post(
        '/admin/payment-links',
        { order_id: draftId },
        { headers, validateStatus: () => true },
      );

      expect([created.status, medusaErrorBody.parse(created.data).message]).toEqual([
        404,
        `Order ${draftId} has no open payment collection`,
      ]);
      const [stored] = await container
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .listPaymentCollections({ id: collection?.id ?? '' });
      expect(stored?.metadata ?? null).toBeNull();
      const tokenIssuedBeforeDraftCheck = 'old-token';
      await container.resolve<IPaymentModuleService>(Modules.PAYMENT).updatePaymentCollections(collection?.id ?? '', {
        metadata: { payment_link_token: tokenIssuedBeforeDraftCheck },
      });
      const page = await api.get(`/store/payment-links/${collection?.id}`, {
        headers: { ...store.headers, 'x-payment-link-token': tokenIssuedBeforeDraftCheck },
        validateStatus: () => true,
      });
      expect([page.status, medusaErrorBody.parse(page.data).message]).toEqual([404, 'Payment link not found']);
    });

    it('refuses to abandon an unpaid link and does not know the collection of an open cart', async () => {
      const { store, headers, collectionId } = await issuedPaymentLink();
      const { data: ofOpenCart } = await api.post(
        '/store/payment-collections',
        { cart_id: await createCart(api, store) },
        { headers: store.headers },
      );
      const abandon = (id: string) => api.post(`/admin/payment-links/${id}/abandon`, {}, { headers }).catch(answerOf);

      const unpaid = await abandon(collectionId);
      const ofCart = await abandon(paymentCollectionBody.parse(ofOpenCart).payment_collection.id);

      expect([unpaid.status, medusaErrorBody.parse(unpaid.data).message, ofCart.status]).toEqual([
        409,
        'The payment of the link is not stuck: it is not recorded as authorized. Nothing was changed.',
        404,
      ]);
    });

    it('deletes a pending session of another provider and issues the payment link', async () => {
      const { created, collectionId, sessions, stored } = await orderWithForeignSession();

      expect([created.status, paymentLinkBody.parse(created.data).payment_link.payment_collection_id]).toEqual([
        200,
        collectionId,
      ]);
      expect(sessions).toEqual([]);
      const anyToken: unknown = expect.any(String);
      expect(stored?.metadata).toEqual({ payment_link_token: anyToken });
    });

    it('refuses a payment link while a session of another provider may already hold money', async () => {
      const { created, sessions, stored } = await orderWithForeignSession(PaymentSessionStatus.PENDING_AUTHORIZATION);

      expect([created.status, created.data]).toEqual([
        409,
        {
          code: 'payment_link_conflict',
          type: 'conflict',
          message:
            'The open payment already has a payment session of pp_system_default (status pending_authorization) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.',
        },
      ]);
      expect(sessions.map(({ status }) => status)).toEqual(['pending_authorization']);
      expect(stored?.metadata ?? null).toBeNull();
    });
  },
});
