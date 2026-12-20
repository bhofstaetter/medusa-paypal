import type { ILockingModule, IPaymentModuleService, IPaymentProvider } from '@medusajs/framework/types';
import { Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { createOrderPaymentCollectionWorkflow } from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it, vi } from 'vitest';

import PayPalProviderService from '../.medusa/server/src/providers/paypal/service';
import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';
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

const collectionsOf = (order: { payment_collections: { id: string; metadata: unknown }[] }) =>
  order.payment_collections.map(({ id, metadata }) => ({ id, metadata }));

type ProviderService = { __container__: object; retrieveProvider: (id: string) => IPaymentProvider };

// The module's PayPal provider, swapped for one with the option disable_funding
function withDisabledFunding(payment: IPaymentModuleService, disable_funding: string[]) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, no-underscore-dangle -- the module keeps its providers private
  const providers = (payment as unknown as { paymentProviderService_: ProviderService }).paymentProviderService_;
  const provider = new PayPalProviderService(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, no-underscore-dangle -- the module container every provider gets
    providers.__container__ as ConstructorParameters<typeof PayPalProviderService>[0],
    { client_id: 'test-client-id', client_secret: 'test-client-secret', webhook_id: 'WHTEST', disable_funding },
  );
  return vi.spyOn(providers, 'retrieveProvider').mockReturnValue(provider);
}

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    it('reuses the open PayPal order of a payment link and hides its token from store order responses', async () => {
      const store = await seedStore(getContainer());
      const customer = await loginAsCustomer(api, store);
      const checkout = fakePayPal();
      const cartId = await createCart(api, store, customer);
      await startPayPalSession(api, store, cartId);
      checkout.state.status = 'APPROVED';
      checkout.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = checkout.captureWith('COMPLETED');
      const { data: placed } = await completeCart(api, store, cartId);
      const orderId: string = placed.order.id;
      // An open amount as an order edit leaves it; POST /admin/payment-collections is blocked by the plugin
      await createOrderPaymentCollectionWorkflow(getContainer()).run({ input: { order_id: orderId, amount: 20 } });
      const { data: link } = await api.post(
        '/admin/payment-links',
        { order_id: orderId },
        { headers: await loginAsAdmin(api, getContainer()) },
      );
      const collectionId: string = link.payment_link.payment_collection_id;
      const token = new URL(link.payment_link.url).hash.replace('#token=', '');
      // The paid checkout order is not read again; the link gets a fresh PayPal order
      const paypal = fakePayPal();
      const swapped = withDisabledFunding(getContainer().resolve<IPaymentModuleService>(Modules.PAYMENT), ['card']);

      const started = await api.post(
        `/store/payment-links/${collectionId}/paypal`,
        { token },
        { headers: store.headers },
      );
      const reused = await api.post(
        `/store/payment-links/${collectionId}/paypal`,
        { token },
        { headers: store.headers },
      );

      swapped.mockRestore();

      const storefrontSession = { paypal_order_id: PAYPAL_ORDER_ID, intent: 'CAPTURE', disable_funding: ['card'] };
      expect([started.data, reused.data]).toStrictEqual([storefrontSession, storefrontSession]);
      // the second call reads the order at PayPal from the workflow step instead of creating another one
      expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        'POST /v2/checkout/orders',
        `GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`,
      ]);

      const one = await api.get(`/store/orders/${orderId}`, { headers: store.headers });
      const list = await api.get('/store/orders?fields=*payment_collections', {
        headers: { ...store.headers, ...customer },
      });

      for (const order of [one.data.order, list.data.orders[0]]) {
        expect(collectionsOf(order)).toContainEqual({ id: collectionId, metadata: {} });
        expect(JSON.stringify(order)).not.toContain(token);
      }

      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const completed = await api.post(
        `/store/payment-links/${collectionId}/complete`,
        { token, paypal_funding_source: 'sepa' },
        { headers: store.headers },
      );

      expect(completed.status).toBe(200);
      const [paidCollection] = await getContainer()
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .listPaymentCollections({ id: collectionId }, { relations: ['payments'] });
      expect(paidCollection?.payments?.map(({ data }) => data?.['funding_source'])).toEqual(['sepa']);
    });

    async function orderWithForeignSession(status?: PaymentSessionStatus) {
      const container = getContainer();
      const store = await seedStore(container);
      const customer = await loginAsCustomer(api, store);
      const checkout = fakePayPal();
      const cartId = await createCart(api, store, customer);
      await startPayPalSession(api, store, cartId);
      checkout.state.status = 'APPROVED';
      checkout.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = checkout.captureWith('COMPLETED');
      const { data: placed } = await completeCart(api, store, cartId);
      const orderId: string = placed.order.id;
      const {
        result: [collection],
      } = await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: orderId, amount: 20 } });
      const collectionId = collection?.id ?? '';
      const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
      // as a storefront that lets buyers pay open amounts with another provider would
      const session = await payment.createPaymentSession(collectionId, {
        provider_id: 'pp_system_default',
        currency_code: 'eur',
        amount: 20,
        data: {},
      });
      if (status) {
        // as the webhook of an asynchronous provider (bank transfer) would
        await payment.updatePaymentSession({ id: session.id, currency_code: 'eur', amount: 20, data: {}, status });
      }
      const created = await api
        .post('/admin/payment-links', { order_id: orderId }, { headers: await loginAsAdmin(api, container) })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);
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
      await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: placed.order.id, amount: 20 } });
      const headers = await loginAsAdmin(api, container);
      const { data } = await api.post('/admin/payment-links', { order_id: placed.order.id }, { headers });
      const collectionId: string = data.payment_link.payment_collection_id;
      const token = new URL(data.payment_link.url).hash.replace('#token=', '');
      return { store, headers, collectionId, token };
    }

    // authorizePaymentSession saves the session status itself and then throws NOT_ALLOWED (payment-module.js 2.24.1:255-262)
    it('answers a payment link that PayPal declines with 422 and asks for a new payment', async () => {
      const { store, collectionId, token } = await issuedPaymentLink();
      const paypal = fakePayPal();
      await api.post(`/store/payment-links/${collectionId}/paypal`, { token }, { headers: store.headers });
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('DECLINED');

      const declined = await api
        .post(`/store/payment-links/${collectionId}/complete`, { token }, { headers: store.headers })
        .catch((error: { response: { status: number; data: { message: string } } }) => error.response);

      expect([declined.status, declined.data.message]).toEqual([
        422,
        'PayPal declined the payment; start a new payment',
      ]);
    });

    // The collection reaches its order through the link Order-PaymentCollection (payment_collection.order)
    it('refuses to abandon an unpaid link and does not know the collection of an open cart', async () => {
      const { store, headers, collectionId } = await issuedPaymentLink();
      const { data: ofOpenCart } = await api.post(
        '/store/payment-collections',
        { cart_id: await createCart(api, store) },
        { headers: store.headers },
      );
      const abandon = (id: string) =>
        api
          .post(`/admin/payment-links/${id}/abandon`, {}, { headers })
          .catch((error: { response: { status: number; data: { message: string } } }) => error.response);

      const unpaid = await abandon(collectionId);
      const ofCart = await abandon(ofOpenCart.payment_collection.id);

      expect([unpaid.status, unpaid.data.message, ofCart.status]).toEqual([
        409,
        'The payment of the link is not stuck: it is not recorded as authorized. Nothing was changed.',
        404,
      ]);
    });

    it('deletes a pending session of another provider and issues the payment link', async () => {
      const { created, collectionId, sessions, stored } = await orderWithForeignSession();

      expect([created.status, created.data.payment_link.payment_collection_id]).toEqual([200, collectionId]);
      expect(sessions).toEqual([]);
      expect(stored?.metadata).toEqual({ payment_link_token: expect.any(String) });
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

    it('answers 409 payment_link_busy while another request holds the lock of the payment link', async () => {
      const container = getContainer();
      const headers = await loginAsAdmin(api, container);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      await locking.acquire('pay_col_busy', { ownerId: 'another-request', expire: 60 });

      const busy = await api
        .post('/admin/payment-links/pay_col_busy/abandon', {}, { headers })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);
      await locking.release('pay_col_busy', { ownerId: 'another-request' });

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_link_busy',
          type: 'conflict',
          message: 'The payment is being processed by another request. Please try again shortly.',
        },
      ]);
    });

    it('tells the caller of a refund that another refund of the payment is still running', async () => {
      const container = getContainer();
      const headers = await loginAsAdmin(api, container);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      // acquire, as Medusa's acquireLockStep takes a lock: the plugin must not wait on a different mechanism
      await locking.acquire('payment-refund:pay_busy', { ownerId: 'another-refund', expire: 120 });

      const busy = await api
        .post('/admin/payments/pay_busy/refund', { amount: 1 }, { headers })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);
      await locking.release('payment-refund:pay_busy', { ownerId: 'another-refund' });

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_refund_busy',
          type: 'conflict',
          message: expect.stringContaining('Another refund of payment pay_busy is still running'),
        },
      ]);
    }, 90_000);
    it('lets one of two payment link requests at once take the lock of the link, the other answers busy', async () => {
      const container = getContainer();
      const slowStep = createStep('hold-payment-link-lock', async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return new StepResponse(undefined);
      });
      const twoAtOnce = createWorkflow('two-link-requests-at-once', (input: { key: string; timeout: number }) => {
        acquirePaymentLinkLockStep(input);
        slowStep();
        releasePaymentLinkLockStep(input);
        return new WorkflowResponse(input);
      });

      const results = await Promise.allSettled(
        [1, 2].map(() => twoAtOnce(container).run({ input: { key: 'pay_col_race', timeout: 0 } })),
      );

      expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
        reason: { type: 'conflict', code: 'payment_link_busy' },
      });
    });

    it('does not let an old holder release the lock of the new holder', async () => {
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      await locking.acquire('pay_col_owner', { ownerId: 'new', expire: 60 });

      await locking.release('pay_col_owner', { ownerId: 'old' });
      const stillHeld = await locking.acquire('pay_col_owner', { ownerId: 'third', expire: 60 }).then(
        () => false,
        () => true,
      );
      await locking.release('pay_col_owner', { ownerId: 'new' });

      expect(stillHeld).toBe(true);
    });
  },
});
