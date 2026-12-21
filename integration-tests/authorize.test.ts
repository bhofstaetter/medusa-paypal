import type { IEventBusModuleService } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { recordedReply, authorizationOf } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  completeCart,
  eventually,
  createCart,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  startPayPalSession,
  webhookEvent,
} from './helpers';
import { apiOf, completionBody, orderBody } from './http';

// Read by examples/backend/medusa-config.ts when the runner loads it: PayPal orders get intent AUTHORIZE
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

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
      expect(after.refunds.map((refund) => Number(refund.amount))).toEqual([30]);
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
      // The merchant voids the authorization in PayPal; the order stays COMPLETED there, as recorded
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
  },
});
