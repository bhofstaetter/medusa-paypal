import type { IPaymentModuleService, PaymentCollectionDTO } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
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
import { apiOf, orderBody, paymentLinkBody } from './http';

// Read by examples/backend/medusa-config.ts when this file's app boots; vitest runs each file in its own process
process.env['PAYPAL_DISABLE_FUNDING'] = 'card';

const storeOrder = z.looseObject({
  payment_collections: z.array(
    z.looseObject({ id: z.string(), metadata: z.record(z.string(), z.unknown()).nullish() }),
  ),
}) satisfies z.ZodType<{
  payment_collections: (Pick<PaymentCollectionDTO, 'id'> & { metadata?: PaymentCollectionDTO['metadata'] | null })[];
}>;

const collectionsOf = (order: z.infer<typeof storeOrder>) =>
  order.payment_collections.map(({ id, metadata }) => ({ id, metadata }));

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('reuses the open PayPal order of a payment link and hides its token from store order responses', async () => {
      const store = await seedStore(getContainer());
      const customer = await loginAsCustomer(api, store);
      const checkout = fakePayPal();
      const cartId = await createCart(api, store, customer);
      await startPayPalSession(api, store, cartId);
      checkout.state.status = 'APPROVED';
      checkout.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = checkout.captureWith('COMPLETED');
      const { data: placed } = await completeCart(api, store, cartId);
      const orderId = orderBody.parse(placed).order.id;
      await createOrderPaymentCollectionWorkflow(getContainer()).run({ input: { order_id: orderId, amount: 20 } });
      const { data: created } = await api.post(
        '/admin/payment-links',
        { order_id: orderId },
        { headers: await loginAsAdmin(api, getContainer()) },
      );
      const { payment_link: link } = paymentLinkBody.parse(created);
      const collectionId = link.payment_collection_id;
      const token = new URL(link.url).hash.replace('#token=', '');
      const linkPayPal = fakePayPal();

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

      const storefrontSession = { paypal_order_id: PAYPAL_ORDER_ID, intent: 'CAPTURE', disable_funding: ['card'] };
      expect([started.data, reused.data]).toStrictEqual([storefrontSession, storefrontSession]);
      const createdThenReadAgain = ['POST /v2/checkout/orders', `GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`];
      expect(linkPayPal.calls.map((call) => `${call.method} ${call.path}`)).toEqual(createdThenReadAgain);

      const one = await api.get(`/store/orders/${orderId}`, { headers: store.headers });
      const list = await api.get('/store/orders?fields=*payment_collections', {
        headers: { ...store.headers, ...customer },
      });

      const { order: single } = z.object({ order: storeOrder }).parse(one.data);
      const {
        orders: [listed],
      } = z.object({ orders: z.tuple([storeOrder], z.unknown()) }).parse(list.data);
      for (const order of [single, listed]) {
        expect(collectionsOf(order)).toContainEqual({ id: collectionId, metadata: {} });
        expect(JSON.stringify(order)).not.toContain(token);
      }

      linkPayPal.state.status = 'APPROVED';
      linkPayPal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = linkPayPal.captureWith('COMPLETED');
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
  },
});
