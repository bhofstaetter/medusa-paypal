import type { ILockingModule, IPaymentModuleService, IPaymentProvider } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import {
  capturePaymentWorkflowId,
  createOrderPaymentCollectionWorkflow,
  updateRegionsWorkflow,
} from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it, vi } from 'vitest';

import reconcilePayPalPaymentsJob from '../.medusa/server/src/jobs/reconcile-paypal-payments';
import { PayPalProviderService } from '../.medusa/server/src/providers/paypal/lib/service';
import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';
import { executeLocked } from '../.medusa/server/src/workflows/paypal-checkout/lib/execute-locked';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  holdPaymentLinkLock,
  loginAsAdmin,
  loginAsCustomer,
  paymentOfCart,
  seedStore,
  startPayPalSession,
} from './helpers';
import type { Store } from './helpers';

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
    // A cart paid with PayPal (captured as CAP1); the next refund of CAP1 is answered by paypal
    async function paidPayPalCart(store: Store, paypal: ReturnType<typeof fakePayPal>) {
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      await completeCart(api, store, cartId);
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      return cartId;
    }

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
      const orderId: string = placed.order.id;
      return { store, headers, collectionId, token, orderId };
    }

    // A link whose buyer has started the PayPal payment
    async function startedPaymentLink() {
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

    async function collectionIdsOfOrder(orderId: string): Promise<string[]> {
      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'order', fields: ['payment_collections.id'], filters: { id: orderId } });
      return (data[0]?.payment_collections ?? []).map((collection: { id: string } | null) => collection?.id);
    }

    // delete-order-payment-collection (2.23.0-2.25.0) unlinks any not_paid collection from its order without a lock or
    // a look at PayPal; the link would then answer 404 while PayPal holds the buyer's money
    it('refuses to delete a payment-link collection while PayPal holds the money of a capture whose answer was lost', async () => {
      const { store, headers, collectionId, token, orderId, paypal } = await startedPaymentLink();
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

      expect([refused.status, refused.data.message]).toEqual([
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

    // authorize-payment-session-for-order authorizes only a session in pending_authorization (2.23.0-2.25.0), a status
    // the PayPal provider never reports
    it('refuses to authorize the PayPal session of a payment link through the admin order route', async () => {
      const { headers, orderId, paypal, session } = await startedPaymentLink();
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const callsBefore = paypal.calls.length;

      const answer = await api.post(
        `/admin/orders/${orderId}/payment-sessions/authorize`,
        { payment_session_id: session.id },
        { headers, validateStatus: () => true },
      );

      expect([answer.status, answer.data.message]).toEqual([
        400,
        `Payment session ${session.id} is not in pending_authorization status`,
      ]);
      expect(paypal.calls.slice(callsBefore)).toEqual([]);
    });

    // update-payment-session-client-data (2.23.0-2.25.0) puts the body under data.client and calls updatePayment with
    // the session's own amount; the provider then answers from the stored data without asking PayPal
    it('leaves the PayPal session of a payment link as it is when the store route sets client data', async () => {
      const { store, collectionId, paypal, payment, session } = await startedPaymentLink();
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

    // setStepSuccess/setStepFailure act on a step in status waiting, which every step has while it runs
    // (transaction-orchestrator.js 2.23.2:716, :1247-1290)
    it.each(['success', 'failure'])(
      'refuses to set a step %s in a workflow that moves PayPal money',
      async (outcome) => {
        const headers = await loginAsAdmin(api, getContainer());

        const answer = await api.post(
          `/admin/workflows-executions/${capturePaymentWorkflowId}/steps/${outcome}`,
          { transaction_id: 'trx_1', step_id: 'capture-payment' },
          { headers, validateStatus: () => true },
        );

        expect([answer.status, answer.data.message]).toEqual([
          400,
          expect.stringContaining('can capture or refund a PayPal payment without the plugin'),
        ]);
      },
    );

    // A link goes only to an open order collection; should the collection of a cart be open again, cart routes show it
    it('hides a payment-link token on the collection of a cart from store cart responses', async () => {
      const store = await seedStore(getContainer());
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      await getContainer()
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .updatePaymentCollections(data.payment_collection.id, { metadata: { payment_link_token: 'secret-token' } });

      const cart = await api.get(`/store/carts/${cartId}`, { headers: store.headers });

      expect(cart.data.cart.payment_collection).toMatchObject({ id: data.payment_collection.id, metadata: {} });
      expect(JSON.stringify(cart.data)).not.toContain('secret-token');
    });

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
    // A confirmed draft order edit gives a draft order a payment collection (confirm-draft-order-edit.js 2.24.1:103);
    // DELETE /admin/draft-orders/:id removes every link of the order without a lock or a look at PayPal
    // (delete-draft-order.js), which would leave a paid link payment without an order
    it('creates no payment link for a draft order and shows no link page for one', async () => {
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
      const draftId: string = data.draft_order.id;
      const {
        result: [collection],
      } = await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: draftId, amount: 20 } });

      const created = await api.post(
        '/admin/payment-links',
        { order_id: draftId },
        { headers, validateStatus: () => true },
      );

      expect([created.status, created.data.message]).toEqual([404, `Order ${draftId} has no open payment collection`]);
      const [stored] = await container
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .listPaymentCollections({ id: collection?.id ?? '' });
      expect(stored?.metadata ?? null).toBeNull();
      // a link issued before this check
      await container
        .resolve<IPaymentModuleService>(Modules.PAYMENT)
        .updatePaymentCollections(collection?.id ?? '', { metadata: { payment_link_token: 'old-token' } });
      const page = await api.get(`/store/payment-links/${collection?.id}`, {
        headers: { ...store.headers, 'x-payment-link-token': 'old-token' },
        validateStatus: () => true,
      });
      expect([page.status, page.data.message]).toEqual([404, 'Payment link not found']);
    });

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
      const release = await holdPaymentLinkLock(container, 'pay_col_busy');

      // the abandon workflow waits 10 s for the lock, then answers
      const busy = await api
        .post('/admin/payment-links/pay_col_busy/abandon', {}, { headers })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);
      await release();

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_link_busy',
          type: 'conflict',
          message: 'The payment is being processed by another request. Please try again shortly.',
        },
      ]);
    }, 30_000);

    // the storefront routes wait 30 s for the lock of the link (the abandon route above 10 s), then answer
    it.each(['paypal', 'complete'])(
      'answers 409 payment_link_busy on POST /store/payment-links/:id/%s while another request holds the lock',
      async (route) => {
        const container = getContainer();
        const store = await seedStore(container);
        const release = await holdPaymentLinkLock(container, 'pay_col_busy_store');

        const busy = await api
          .post(`/store/payment-links/pay_col_busy_store/${route}`, { token: 'token' }, { headers: store.headers })
          .catch((error: { response: { status: number; data: unknown } }) => error.response);
        await release();

        expect([busy.status, busy.data]).toMatchObject([409, { code: 'payment_link_busy', type: 'conflict' }]);
      },
      60_000,
    );

    it('tells the caller of a refund that another refund of the payment is still running', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const payment = await paymentOfCart(container, await paidPayPalCart(store, paypal));
      const headers = await loginAsAdmin(api, container);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      // another refund, which holds the key the way the plugin's refund takes it (execute, only the plugin uses this key)
      let finishOtherRefund: (() => void) | undefined;
      const otherRefund = new Promise<void>((resolve) => (finishOtherRefund = resolve));
      const holding = new Promise<void>((held) => {
        void locking.execute(`payment-refund:${payment.id}`, () => (held(), otherRefund), { timeout: 5 });
      });
      await holding;

      const busy = await api
        .post(`/admin/payments/${payment.id}/refund`, { amount: 1 }, { headers })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);
      finishOtherRefund?.();

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_refund_busy',
          type: 'conflict',
          message: expect.stringContaining(`Another refund of payment ${payment.id} is still running`),
        },
      ]);
      expect(paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund')).toEqual([]);
    }, 90_000);

    it('does not start a refund whose caller hung up while it waited for another refund of the payment', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await paidPayPalCart(store, paypal);
      const payment = await paymentOfCart(container, cartId);
      const headers = await loginAsAdmin(api, container);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      const key = `payment-refund:${payment.id}`;
      let finishOtherRefund: (() => void) | undefined;
      const otherRefund = new Promise<void>((resolve) => (finishOtherRefund = resolve));
      await new Promise<void>((held) => {
        void locking.execute(key, () => (held(), otherRefund), { timeout: 5 });
      });
      const execute = vi.spyOn(locking, 'execute');
      const hangUp = new AbortController();
      const refund = api
        .post(`/admin/payments/${payment.id}/refund`, { amount: 30 }, { headers, signal: hangUp.signal })
        .catch((error: unknown) => error);
      // the request waits for the lock: the plugin asked for it while the other refund holds it
      await vi.waitFor(() => expect(execute.mock.calls.map(([called]) => called)).toEqual([key]), { timeout: 30_000 });
      hangUp.abort();
      await refund;
      // the server sees the hang-up; were it later, the refund would start and the test fail, it cannot pass by it
      await new Promise((resolve) => setTimeout(resolve, 500));
      finishOtherRefund?.();
      // the waiting refund takes the lock and ends
      await execute.mock.results[0]?.value;
      const keys = execute.mock.calls.map(([called]) => called);
      execute.mockRestore();

      expect(keys).toEqual([key]);
      expect(paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund')).toEqual([]);
      expect((await paymentOfCart(container, cartId)).refunds).toEqual([]);
    }, 90_000);

    // Postgres locking (CI's second run): each refund holds a pool connection (maximum 10) while it waits and runs; 10 at
    // once exhausted the pool before the limit (500 after 60 s, a store request waited 60 s, the reconciliation failed)
    it('runs at most 2 admin refunds of PayPal payments at once and refuses the others at once', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const headers = await loginAsAdmin(api, container);
      const cartIds: string[] = [];
      let paypal = fakePayPal();
      for (let i = 0; i < 10; i++) {
        paypal = fakePayPal();
        // oxlint-disable-next-line no-await-in-loop -- one checkout per fake PayPal order
        cartIds.push(await paidPayPalCart(store, paypal));
      }
      const payments = await Promise.all(cartIds.map(async (cartId) => (await paymentOfCart(container, cartId)).id));
      let running = 0;
      let mostAtOnce = 0;
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = async (call) => {
        mostAtOnce = Math.max(mostAtOnce, ++running);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        running--;
        return paypal.refundAnswer(call);
      };

      const run = reconcilePayPalPaymentsJob(container).then(() => 'done');
      const refunds = Promise.all(
        payments.map(async (id: string) => {
          const { status, data } = await api.post(
            `/admin/payments/${id}/refund`,
            { amount: 1 },
            { headers, validateStatus: () => true, timeout: 30_000 },
          );
          return { status, data };
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      const probeStart = Date.now();
      const probe = await api.get('/store/regions', { headers: store.headers, timeout: 30_000 });
      const probeMs = Date.now() - probeStart;
      const answers = await refunds;
      const refunded = answers.filter(({ status }) => status === 200).length;
      const rows = await Promise.all(cartIds.map(async (cartId) => (await paymentOfCart(container, cartId)).refunds));

      expect({
        refunded: refunded >= 2,
        refused: answers.filter(({ status }) => status !== 200),
        mostAtOnce,
        paypalRefunds: paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund').length,
        rows: rows.flat().length,
        probe: [probe.status, probeMs < 10_000],
        run: await run,
      }).toEqual({
        refunded: true,
        refused: Array.from({ length: 10 - refunded }, () => ({
          status: 409,
          data: {
            code: 'payment_refund_busy',
            type: 'conflict',
            message:
              '2 refunds of PayPal payments are already running or waiting in this server process, this refund was not started; retry in a few seconds, with the same idempotency key if you sent one',
          },
        })),
        mostAtOnce: 2,
        paypalRefunds: refunded,
        rows: refunded,
        probe: [200, true],
        run: 'done',
      });
    }, 300_000);

    it("leaves the refund of another provider's payment to Medusa: no refund lock, a canceled order is refused", async () => {
      const container = getContainer();
      const store = await seedStore(container);
      await updateRegionsWorkflow(container).run({
        input: {
          selector: { id: store.regionId },
          update: { payment_providers: [PAYPAL_PROVIDER_ID, 'pp_system_default'] },
        },
      });
      const headers = await loginAsAdmin(api, container);
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      await api.post(
        `/store/payment-collections/${data.payment_collection.id}/payment-sessions`,
        { provider_id: 'pp_system_default' },
        { headers: store.headers },
      );
      const placed = await completeCart(api, store, cartId);
      const payment = await paymentOfCart(container, cartId);
      await api.post(`/admin/payments/${payment.id}/capture`, {}, { headers });
      await container.resolve(Modules.ORDER).cancel(placed.data.order.id);
      const execute = vi.spyOn(container.resolve<ILockingModule>(Modules.LOCKING), 'execute');

      const refund = await api.post(
        `/admin/payments/${payment.id}/refund`,
        { amount: 5 },
        { headers, validateStatus: () => true },
      );
      const keys = execute.mock.calls.map(([key]) => key);
      execute.mockRestore();

      expect({
        status: refund.status,
        message: refund.data.message,
        keys,
        refunds: (await paymentOfCart(container, cartId)).refunds,
      }).toEqual({
        status: 400,
        message: `Order with id ${placed.data.order.id} has been canceled.`,
        keys: [],
        refunds: [],
      });
    });

    it('lets one of two payment link requests at once take the lock of the link, the other answers busy', async () => {
      const container = getContainer();
      const slowStep = createStep('hold-payment-link-lock', async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return new StepResponse(undefined);
      });
      const twoAtOnce = createWorkflow(
        'two-link-requests-at-once',
        (input: { payment_collection_id: string; timeout: number }) => {
          const lock = acquirePaymentLinkLockStep(input);
          slowStep();
          releasePaymentLinkLockStep(lock);
          return new WorkflowResponse(input);
        },
      );

      const results = await Promise.allSettled(
        [1, 2].map(() => twoAtOnce(container).run({ input: { payment_collection_id: 'pay_col_race', timeout: 0 } })),
      );

      expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
        reason: { type: 'conflict', code: 'payment_link_busy' },
      });
    });

    // Runs with every locking provider; CI runs this file once more with LOCKING_POSTGRES=true (the example backend then uses the
    // Postgres one), see .github/workflows/ci.yml
    it('takes its lock the way Medusa does: excluded by a holder from acquire, free again after the job', async () => {
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      await locking.acquire('cart_lock_key', { ownerId: 'medusa-complete-cart', expire: 60 });

      const refused = await executeLocked(locking, 'cart_lock_key', () => Promise.resolve('ran'), { timeout: 0 }).catch(
        (error: unknown) => error,
      );
      await locking.release('cart_lock_key', { ownerId: 'medusa-complete-cart' });
      const ran = await executeLocked(locking, 'cart_lock_key', () => Promise.resolve('ran'), { timeout: 0 });
      // the key is free again: Medusa's own acquire gets it
      await locking.acquire('cart_lock_key', { ownerId: 'medusa-complete-cart', expire: 60 });
      await locking.release('cart_lock_key', { ownerId: 'medusa-complete-cart' });

      expect({ refused: refused instanceof Error, ran }).toEqual({ refused: true, ran: 'ran' });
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
