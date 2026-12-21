import {
  assertOrderPayPalPaymentIsCaptured,
  deleteUnauthorizedPayPalSessionsOf,
  findOrderIdOf,
} from '@bhofstaetter/medusa-paypal/paypal-checkout';
import type { IEventBusModuleService, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { deletePaymentSessionsWorkflow } from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { recordedReply, authorizationOf } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  SIGNED_HEADERS,
  completeCart,
  eventually,
  createCart,
  fakePayPal,
  first,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  startPayPalSession,
  webhookEvent,
} from './helpers';
import { apiOf, completionBody, orderBody } from './http';
import { recordedQueryOf } from './recorded-query';

// Read by examples/backend/medusa-config.ts when the runner loads it: PayPal orders get intent AUTHORIZE
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

const AMOUNT_EUR = 110;

async function storeOrder(container: MedusaContainer) {
  return container.resolve(Modules.ORDER).createOrders({
    currency_code: 'eur',
    email: 'erika@example.com',
    items: [{ title: 'Shirt', quantity: 1, unit_price: AMOUNT_EUR }],
  });
}

async function storeCollectionOf(container: MedusaContainer, orderId: string, providerIds: string[]) {
  const payments = container.resolve(Modules.PAYMENT);
  const collection = await payments.createPaymentCollections({ currency_code: 'eur', amount: AMOUNT_EUR });
  await container.resolve(ContainerRegistrationKeys.LINK).create({
    [Modules.ORDER]: { order_id: orderId },
    [Modules.PAYMENT]: { payment_collection_id: collection.id },
  });
  const sessionIds: string[] = [];
  for (const provider_id of providerIds) {
    // oxlint-disable-next-line no-await-in-loop -- one session after the other, their order names them in the test
    const session = await payments.createPaymentSession(collection.id, {
      provider_id,
      currency_code: 'eur',
      amount: AMOUNT_EUR,
      data: {},
    });
    sessionIds.push(session.id);
  }
  return { collectionId: collection.id, sessionIds };
}

async function storeReturn(container: MedusaContainer) {
  const { id: orderId } = await storeOrder(container);
  const { id: returnId } = await container.resolve(Modules.ORDER).createReturns({ order_id: orderId });
  return { orderId, returnId };
}

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('authorizes on completion, captures from the admin and refunds partially', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      const created: unknown = JSON.parse(paypal.calls[0]?.body ?? '{}');
      expect(z.object({ intent: z.string() }).parse(created).intent).toBe('AUTHORIZE');
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [paypal.authorization()] };
        return { status: 201, body: paypal.orderBody() };
      };
      const completed = await completeCart(api, store, cartId);
      expect([completed.status, completionBody.parse(completed.data).type]).toEqual([200, 'order']);
      const authorized = await paymentOfCart(getContainer(), cartId);
      expect([authorized.captured_at, authorized.data.authorization_id]).toEqual([null, 'AUTH1']);
      paypal.routes['POST /v2/payments/authorizations/AUTH1/capture'] = paypal.captureAnswer;
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      const headers = await loginAsAdmin(api, getContainer());

      const captured = await api.post(`/admin/payments/${authorized.id}/capture`, {}, { headers });
      paypal.state.payments = { captures: [paypal.capture()] };
      const refunded = await api.post(`/admin/payments/${authorized.id}/refund`, { amount: 30 }, { headers });

      expect([captured.status, refunded.status]).toEqual([200, 200]);
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.captured_at).toEqual(expect.any(Date));
      expect(after.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: 'CAP1', paypal_refund_ids: ['REF1'] });
      expect(after.refunds.map((refund) => refund.amount)).toEqual([30]);
    });

    it('voids the PayPal authorization when the admin cancels the order', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [paypal.authorization()] };
        return { status: 201, body: paypal.orderBody() };
      };
      paypal.routes['POST /v2/payments/authorizations/AUTH1/void'] = () => recordedReply('void-authorization', 'void');
      const placed = await completeCart(api, store, cartId);
      const alerts: unknown[] = [];
      getContainer()
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .subscribe('paypal.alert', (event) => Promise.resolve(void alerts.push(event.data)), {
          subscriberId: 'test-paypal-alert-cancel',
        });
      const headers = await loginAsAdmin(api, getContainer());
      const before = paypal.calls.length;

      const canceled = await api.post(`/admin/orders/${orderBody.parse(placed.data).order.id}/cancel`, {}, { headers });

      expect(canceled.status).toBe(200);
      expect(paypal.calls.slice(before).filter((call) => call.path.endsWith('/void'))).toHaveLength(1);
      const after = await paymentOfCart(getContainer(), cartId);
      const { data: rows } = await getContainer()
        .resolve('query')
        .graph({
          entity: 'payment',
          fields: ['canceled_at', 'captured_at', 'payment_collection.status'],
          filters: { id: after.id },
        });
      const [payment] = z
        .tuple(
          [
            z.object({
              canceled_at: z.unknown(),
              captured_at: z.unknown(),
              payment_collection: z.object({ status: z.unknown() }),
            }),
          ],
          z.unknown(),
        )
        .parse(rows);
      expect([payment.canceled_at, payment.captured_at, payment.payment_collection.status]).toEqual([
        expect.any(Date),
        null,
        'canceled',
      ]);
      expect(after.data).toMatchObject({ status: 'VOIDED', authorization_id: 'AUTH1' });
      expect(alerts).toEqual([]);
    });

    it('alerts when the authorization of a placed order is voided at PayPal', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [paypal.authorization()] };
        return { status: 201, body: paypal.orderBody() };
      };
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      const alerts: unknown[] = [];
      getContainer()
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .subscribe('paypal.alert', (event) => Promise.resolve(void alerts.push(event.data)), {
          subscriberId: 'test-paypal-alert-void',
        });
      const voided = { ...authorizationOf('VOIDED'), amount: paypal.amount(), custom_id: paypal.state.unit?.custom_id };
      paypal.state.payments = { authorizations: [voided] };

      const hook = await api.post(
        '/hooks/payment/pp_paypal_paypal',
        webhookEvent('WH-1', 'PAYMENT.AUTHORIZATION.VOIDED', voided),
        { headers: SIGNED_HEADERS },
      );

      expect(hook.status).toBe(200);
      const [alert] = await eventually(() => Promise.resolve(alerts.length > 0 ? alerts : undefined));
      expect(alert).toMatchObject({ kind: 'authorization-lost-at-paypal', ids: { authorization_id: 'AUTH1' } });
    });

    it('reads the provider and the capture state of the payments of the order', async () => {
      const container = getContainer();
      const paypal = fakePayPal();
      const orderWithoutPayment = await storeOrder(container);
      const order = await storeOrder(container);
      const { sessionIds } = await storeCollectionOf(container, order.id, [PAYPAL_PROVIDER_ID]);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [paypal.authorization()] };
        return { status: 201, body: paypal.orderBody() };
      };
      paypal.routes['POST /v2/payments/authorizations/AUTH1/capture'] = paypal.captureAnswer;
      const payments = container.resolve(Modules.PAYMENT);
      await payments.authorizePaymentSession(first(sessionIds), {});
      const [payment] = await payments.listPayments({ payment_session_id: sessionIds });
      const { query, requests } = recordedQueryOf(container);

      await expect(assertOrderPayPalPaymentIsCaptured(query, order.id)).rejects.toThrow(
        `order ${order.id} is only authorized; capture it first`,
      );

      expect(requests).toEqual([
        {
          entity: 'order',
          fields: [
            'id',
            'payment_collections.payments.provider_id',
            'payment_collections.payments.captured_at',
            'payment_collections.payments.canceled_at',
          ],
          filters: { id: order.id },
        },
      ]);
      await expect(assertOrderPayPalPaymentIsCaptured(query, orderWithoutPayment.id)).resolves.toBeUndefined();
      await payments.capturePayment({ payment_id: payment?.id ?? '' });
      await expect(assertOrderPayPalPaymentIsCaptured(query, order.id)).resolves.toBeUndefined();
    });

    it('reads the order of an edit target by its id', async () => {
      const { returnId } = await storeReturn(getContainer());
      const { query, requests } = recordedQueryOf(getContainer());

      await findOrderIdOf(query, 'return', returnId);

      expect(requests).toEqual([{ entity: 'return', fields: ['order_id'], filters: { id: returnId } }]);
    });

    it('resolves the order of a return', async () => {
      const stored = [await storeReturn(getContainer()), await storeReturn(getContainer())];
      const { query } = recordedQueryOf(getContainer());

      const found = await Promise.all(stored.map(async ({ returnId }) => findOrderIdOf(query, 'return', returnId)));

      expect(found).toEqual(stored.map(({ orderId }) => orderId));
    });

    it('returns undefined for an unknown claim', async () => {
      const container = getContainer();
      const { orderId } = await storeReturn(container);
      const claim = await container.resolve(Modules.ORDER).createOrderClaims({ order_id: orderId, type: 'refund' });
      const { query } = recordedQueryOf(container);

      await expect(findOrderIdOf(query, 'order_claim', claim.id)).resolves.toBe(orderId);
      await expect(findOrderIdOf(query, 'order_claim', 'claim_1')).resolves.toBeUndefined();
    });

    it('deletes only unauthorized PayPal sessions of open collections', async () => {
      const container = getContainer();
      fakePayPal();
      const order = await storeOrder(container);
      const open = await storeCollectionOf(container, order.id, [
        PAYPAL_PROVIDER_ID,
        PAYPAL_PROVIDER_ID,
        'pp_system_default',
      ]);
      const completed = await storeCollectionOf(container, order.id, [PAYPAL_PROVIDER_ID]);
      const [unauthorizedId, authorizedId, ...otherProviderIds] = open.sessionIds;
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
      await pg('payment_session').where({ id: authorizedId }).update({ status: 'authorized' });
      await pg('payment_collection').where({ id: completed.collectionId }).update({ status: 'completed' });
      const deleted: string[] = [];

      await deleteUnauthorizedPayPalSessionsOf(
        {
          query: container.resolve(ContainerRegistrationKeys.QUERY),
          locking: container.resolve(Modules.LOCKING),
          deleteSessions: (ids) => {
            deleted.push(...ids);
            return deletePaymentSessionsWorkflow(container).run({ input: { ids } });
          },
        },
        order.id,
      );

      const kept = await container
        .resolve(Modules.PAYMENT)
        .listPaymentSessions({ payment_collection_id: [open.collectionId, completed.collectionId] });
      expect(deleted).toEqual([unauthorizedId]);
      expect(new Set(kept.map(({ id }) => id))).toEqual(
        new Set([authorizedId, ...otherProviderIds, ...completed.sessionIds]),
      );
    });
  },
});
