import type { IPaymentModuleService } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { createOrderPaymentCollectionWorkflow } from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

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

      expect([started.data.paypal_order_id, reused.data.paypal_order_id]).toEqual([PAYPAL_ORDER_ID, PAYPAL_ORDER_ID]);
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
    });

    it('refuses a payment link while a session of another provider could still take the money', async () => {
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
      const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
      // as a storefront that lets buyers pay open amounts with another provider would
      await payment.createPaymentSession(collection?.id ?? '', {
        provider_id: 'pp_system_default',
        currency_code: 'eur',
        amount: 20,
        data: {},
      });

      const refused = await api
        .post('/admin/payment-links', { order_id: orderId }, { headers: await loginAsAdmin(api, container) })
        .catch((error: { response: { status: number; data: unknown } }) => error.response);

      expect([refused.status, refused.data]).toEqual([
        409,
        {
          code: 'payment_link_conflict',
          type: 'conflict',
          message:
            'The open payment already has a payment session of pp_system_default (status pending) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.',
        },
      ]);
      const [stored] = await payment.listPaymentCollections({ id: collection?.id ?? '' });
      expect(stored?.metadata ?? null).toBeNull();
    });
  },
});
