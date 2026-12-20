import type { IEventBusModuleService, Logger } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { beforeEach, expect, it, vi } from 'vitest';

import reconcilePayPalPaymentsJob from '../.medusa/server/src/jobs/reconcile-paypal-payments';
import { recordedBody, recordedReply } from '../src/providers/paypal/__tests__/recorded';
import { refundOf } from '../src/providers/paypal/__tests__/unrecordable';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  SIGNED_HEADERS,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
  webhookEvent,
} from './helpers';
import type { Store } from './helpers';

type Payment = Record<string, unknown> & { status?: string; status_details?: object };
type DisputedUnit = { payments: { captures: [Payment]; refunds: [Payment] } };
type DisputedOrder = { purchase_units: [DisputedUnit] };

const HOOK = '/hooks/payment/pp_paypal_paypal';

// Webhook sequences seen in the sandbox (sandbox-cases S6, H5, T3; F: forged, repeated and reordered deliveries), driven by
// recorded events. PAYPAL_AUTO_CAPTURE unset: orders have intent CAPTURE.
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    let store: Store;

    beforeEach(async () => {
      store = await seedStore(getContainer());
    });

    const placedOrderOf = (cartId: string) =>
      eventually(async () => {
        const cart = await sessionsOfCart(getContainer(), cartId);
        return cart.order ? cart : undefined;
      });

    it('places the order from CHECKOUT.ORDER.APPROVED when the buyer closes the tab after approving', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');

      const hook = await api.post(HOOK, webhookEvent('WH-1', 'CHECKOUT.ORDER.APPROVED', paypal.orderBody()), {
        headers: SIGNED_HEADERS,
      });

      expect(hook.status).toBe(200);
      expect((await placedOrderOf(cartId)).order).toEqual({ id: expect.any(String) });
      // the order exists before the webhook's workflow has written the captured session
      const [paidSession] = await eventually(async () => {
        const sessions = (await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions;
        return sessions[0]?.payment?.captured_at ? sessions : undefined;
      });
      expect([paidSession.status, paidSession.data.capture_id]).toEqual(['authorized', 'CAP1']);
      expect(paypal.calls.filter((call) => call.path.endsWith('/capture'))).toHaveLength(1);
    });

    it('ignores an event whose signature PayPal does not confirm', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      paypal.routes['POST /v1/notifications/verify-webhook-signature'] = recordedReply(
        'webhook-events-simulated',
        'verify forged signature',
      );
      const errors = vi.spyOn(getContainer().resolve<Logger>(ContainerRegistrationKeys.LOGGER), 'error');

      const hook = await api.post(HOOK, webhookEvent('WH-1', 'CHECKOUT.ORDER.APPROVED', paypal.orderBody()), {
        headers: SIGNED_HEADERS,
      });

      expect(hook.status).toBe(200);
      await eventually(async () =>
        errors.mock.calls.some(([message]) => String(message).includes('WH-1')) ? true : undefined,
      );
      const cart = await sessionsOfCart(getContainer(), cartId);
      expect([cart.order, cart.completed_at]).toEqual([undefined, null]);
      expect(paypal.calls.filter((call) => call.path.endsWith('/capture'))).toEqual([]);
    });

    it('places one order and captures once when the capture event comes twice and before the approval event', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const completed = await completeCart(api, store, cartId);
      expect(completed.data.type).toBe('order');
      const approval = webhookEvent('WH-1', 'CHECKOUT.ORDER.APPROVED', paypal.orderBody());
      const capture = paypal.captureEvent('WH-2');

      const hooks = [
        await api.post(HOOK, capture, { headers: SIGNED_HEADERS }),
        await api.post(HOOK, capture, { headers: SIGNED_HEADERS }),
        await api.post(HOOK, approval, { headers: SIGNED_HEADERS }),
      ];

      expect(hooks.map(({ status }) => status)).toEqual([200, 200, 200]);
      // the events are handled asynchronously; give them the time a delivery takes before looking
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const placed = await placedOrderOf(cartId);
      const payment = await paymentOfCart(getContainer(), cartId);
      expect(placed.payment_collection.payment_sessions).toHaveLength(1);
      expect([payment.captured_at, payment.refunds]).toEqual([expect.any(Date), []]);
      expect(paypal.calls.filter((call) => call.path.endsWith('/capture'))).toHaveLength(1);
      expect(paypal.calls.filter((call) => call.path.includes('/refund'))).toEqual([]);
    });

    it('records a refund made in PayPal from its PAYMENT.CAPTURE.REFUNDED event', async () => {
      const logged = vi.spyOn(getContainer().resolve<Logger>(ContainerRegistrationKeys.LOGGER), 'info');
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect((await completeCart(api, store, cartId)).data.type).toBe('order');
      // The merchant refunds 30.00 in PayPal's dashboard: a refund without the plugin's custom_id
      const { custom_id: _medusaMarker, ...dashboardRefund } = refundOf();
      const refund = { ...dashboardRefund, amount: { currency_code: 'EUR', value: '30.00' } };
      paypal.state.payments = { captures: [paypal.capture('PARTIALLY_REFUNDED')], refunds: [refund] };
      // Booking a refund made outside Medusa reads it at PayPal first
      paypal.routes[`GET /v2/payments/refunds/${String(refundOf()['id'])}`] = { body: refund };

      const hook = await api.post(HOOK, webhookEvent('WH-3', 'PAYMENT.CAPTURE.REFUNDED', refund), {
        headers: SIGNED_HEADERS,
      });

      expect(hook.status).toBe(200);
      // Medusa writes the refund row before it asks the provider; wait for the end of the booking, not the row
      await eventually(async () =>
        logged.mock.calls.some(
          ([message]) => typeof message === 'string' && message.includes('recorded PayPal refund REF1'),
        )
          ? true
          : undefined,
      );
      const payment = await paymentOfCart(getContainer(), cartId);
      expect(payment.refunds.map((booked: { amount: unknown }) => Number(booked.amount))).toEqual([30]);
      expect(paypal.calls.filter((call) => call.method === 'POST' && call.path.includes('/refund'))).toEqual([]);
    });

    it('reports neither a missing capture nor a refund while the buyer disputes the payment', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect((await completeCart(api, store, cartId)).data.type).toBe('order');
      // PayPal's view of the order after the buyer opened a dispute (recording dispute-hold), for this checkout
      const [unit] = recordedBody<DisputedOrder>('dispute-hold', 'get order after dispute').purchase_units;
      const [complaint] = unit.payments.captures;
      const [hold] = unit.payments.refunds;
      paypal.state.payments = {
        captures: [{ ...paypal.capture(), status: complaint.status, status_details: complaint.status_details }],
        refunds: [{ ...hold, custom_id: paypal.state.unit?.custom_id, amount: paypal.amount() }],
      };
      const alerts: unknown[] = [];
      getContainer()
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .subscribe('paypal.alert', async (event) => void alerts.push(event.data), {
          subscriberId: 'test-paypal-alert-dispute',
        });
      const orderReads = () => paypal.calls.filter((call) => call.path === `/v2/checkout/orders/${PAYPAL_ORDER_ID}`);
      const readsBefore = orderReads().length;

      await reconcilePayPalPaymentsJob(getContainer());

      expect(orderReads().length).toBeGreaterThan(readsBefore);
      expect(alerts).toEqual([]);
      expect((await paymentOfCart(getContainer(), cartId)).refunds).toEqual([]);
    });

    it('places the order from the resent capture event once the admin restores the PayPal provider of the region', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      const capture = paypal.captureWith('COMPLETED');
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = () => {
        capture();
        throw new TypeError('fetch failed');
      };
      const captureCalls = () => paypal.calls.filter((call) => call.path.endsWith('/capture')).length;
      await completeCart(api, store, cartId);
      // the lost answer is retried by the client; the webhooks must add no capture to those
      const capturesOfTheLostAnswer = captureCalls();
      const headers = await loginAsAdmin(api, getContainer());
      const setProviders = (payment_providers: string[]) =>
        api.post(`/admin/regions/${store.regionId}`, { payment_providers }, { headers });
      const event = paypal.captureEvent('WH-REGION');

      await setProviders([]);
      expect((await api.post(HOOK, event, { headers: SIGNED_HEADERS })).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect((await sessionsOfCart(getContainer(), cartId)).order).toBeFalsy();

      await setProviders([PAYPAL_PROVIDER_ID]);
      expect((await api.post(HOOK, event, { headers: SIGNED_HEADERS })).status).toBe(200);
      expect((await placedOrderOf(cartId)).order).toBeTruthy();
      expect(captureCalls()).toBe(capturesOfTheLostAnswer);
    });
  },
});
