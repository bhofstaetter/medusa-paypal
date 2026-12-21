import type { IPaymentModuleService } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import {
  completePaymentLinkWorkflow,
  createPaymentLinkWorkflow,
  startPaymentLinkPayPalSessionWorkflow,
} from '../.medusa/server/src/workflows/payment-links';
import { authorizationAged } from '../src/providers/paypal/_testing';
import { PAYPAL_ORDER_ID, fakePayPal, first, loginAsAdmin } from './helpers';
import { apiOf, idOnly } from './http';
import { orderWithOpenCollection } from './payment-link-order';

// Read by examples/backend/medusa-config.ts when the runner loads it: PayPal orders get intent AUTHORIZE
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

const AMOUNT = 40;
const READ_ORDER = `GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`;
const orderCollections = z.tuple([z.looseObject({ payment_collections: z.array(idOnly) })]);

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    const payments = () => getContainer().resolve<IPaymentModuleService>(Modules.PAYMENT);

    async function stuckLinkOfPaidOrder() {
      const container = getContainer();
      const paypal = fakePayPal();
      const { orderId, collectionId } = await orderWithOpenCollection(container, AMOUNT, {
        transactions: [{ amount: AMOUNT, currency_code: 'eur' }],
      });
      const { result: link } = await createPaymentLinkWorkflow(container).run({ input: { order_id: orderId } });
      const access = { payment_collection_id: collectionId, token: link.token };
      await startPaymentLinkPayPalSessionWorkflow(container).run({ input: access });
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [paypal.authorization()] };
        return { status: 201, body: paypal.orderBody() };
      };
      await completePaymentLinkWorkflow(container).run({ input: access });
      paypal.state.payments = {
        authorizations: [{ ...paypal.authorization(), ...authorizationAged('AUTH1', 0, 'VOIDED') }],
      };
      const headers = await loginAsAdmin(api, container);
      const stored = async () => ({
        payment: first(
          (await payments().retrievePaymentCollection(collectionId, { relations: ['payments'] })).payments ?? [],
        ),
        collection: await payments().retrievePaymentCollection(collectionId),
      });
      const abandon = async () => {
        const callsBefore = paypal.calls.length;
        const { status, data } = await api.post(`/admin/payment-links/${collectionId}/abandon`, {}, { headers });
        const paypalCalls = paypal.calls.slice(callsBefore).map(({ method, path }) => `${method} ${path}`);
        return { answer: { status, data }, paypalCalls };
      };
      return { orderId, collectionId, stored, abandon };
    }

    it('runs the workflow for the collection and answers with its id', async () => {
      const { orderId, collectionId, stored, abandon } = await stuckLinkOfPaidOrder();

      const { answer } = await abandon();

      expect(answer).toEqual({ status: 200, data: { payment_collection_id: collectionId } });
      const { payment, collection } = await stored();
      expect([payment.canceled_at, collection.status]).toEqual([expect.any(Date), 'canceled']);
      const changedAt = z.object({ updated_at: z.coerce.date() });
      expect(changedAt.parse(payment).updated_at.getTime()).toBeLessThan(
        changedAt.parse(collection).updated_at.getTime(),
      );
      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'order', fields: ['payment_collections.id'], filters: { id: orderId } });
      expect(orderCollections.parse(data)[0].payment_collections.map(({ id }) => id)).toEqual([collectionId]);
    });

    it('sets the status of the collection to canceled', async () => {
      const { stored, abandon } = await stuckLinkOfPaidOrder();
      const { collection: before } = await stored();

      await abandon();

      expect(before.status).toBe('authorized');
      const changed: unknown = expect.any(Date);
      expect((await stored()).collection).toEqual({ ...before, status: 'canceled', updated_at: changed });
    });

    it('cancels the payment in Medusa', async () => {
      const { stored, abandon } = await stuckLinkOfPaidOrder();
      const { payment: before } = await stored();

      const { paypalCalls } = await abandon();

      expect([before.canceled_at, (await stored()).payment.canceled_at]).toEqual([null, expect.any(Date)]);
      const checkThenOneCancel = [READ_ORDER, READ_ORDER];
      expect(paypalCalls).toEqual(checkThenOneCancel);
    });

    it('leaves a payment alone that is already canceled', async () => {
      const { stored, abandon } = await stuckLinkOfPaidOrder();
      await payments().cancelPayment((await stored()).payment.id);
      const before = await stored();

      const { paypalCalls } = await abandon();

      const after = await stored();
      expect([before.collection.status, after.collection.status]).toEqual(['authorized', 'canceled']);
      expect(after.payment).toEqual(before.payment);
      const checkOnly = [READ_ORDER];
      expect(paypalCalls).toEqual(checkOnly);
    });
  },
});
