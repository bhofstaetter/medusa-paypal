import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { beforeEach, expect, it } from 'vitest';

import {
  PAYPAL_ORDER_ID,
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
} from './helpers';
import type { Store } from './helpers';

// PAYPAL_AUTO_CAPTURE unset: the example backend creates PayPal orders with intent CAPTURE
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    let store: Store;

    beforeEach(async () => {
      store = await seedStore(getContainer());
    });

    it('places the order from the CAPTURE.COMPLETED webhook after a PENDING capture, without refunding', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      expect(session.data['paypal_checkout']).toEqual(expect.objectContaining({ items: expect.any(Array) }));
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('PENDING');

      const pending = await completeCart(api, store, cartId);

      expect([pending.status, pending.data.message]).toEqual([
        400,
        `Session: ${session.id} was not authorized with the provider.`,
      ]);
      const afterPending = await sessionsOfCart(getContainer(), cartId);
      expect(afterPending.order).toBeUndefined();
      const [pendingSession] = afterPending.payment_collection.payment_sessions;
      expect(pendingSession.status).toBe('pending');
      expect(pendingSession.data).toMatchObject({
        session_id: session.id,
        paypal_order_id: PAYPAL_ORDER_ID,
        status: 'COMPLETED',
        capture_id: null,
        paypal_checkout: session.data['paypal_checkout'],
      });

      paypal.state.payments = { captures: [{ id: 'CAP1', status: 'COMPLETED', amount: paypal.amount() }] };
      const event = {
        id: 'WH-1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: { id: 'CAP1', status: 'COMPLETED', amount: paypal.amount(), custom_id: session.id },
      };
      const hook = await api.post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });
      expect(hook.status).toBe(200);

      const placed = await eventually(async () => {
        const cart = await sessionsOfCart(getContainer(), cartId);
        return cart.order ? cart : undefined;
      });
      const [paidSession] = placed.payment_collection.payment_sessions;
      expect(placed.completed_at).not.toBeNull();
      expect(paidSession.payment.captured_at).not.toBeNull();
      expect(paidSession.payment.refunds).toEqual([]);
      expect(paypal.calls.filter((call) => call.path.includes('/refund'))).toEqual([]);
    });

    it('keeps the cart open while the buyer has not approved, and completes it after approval', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');

      const early = await completeCart(api, store, cartId);

      expect([early.status, early.data.message]).toEqual([
        400,
        `Session: ${session.id} was not authorized with the provider.`,
      ]);
      const afterEarly = await sessionsOfCart(getContainer(), cartId);
      expect(afterEarly.payment_collection.payment_sessions[0].data.paypal_checkout).toEqual(
        session.data['paypal_checkout'],
      );
      expect(paypal.calls.map((call) => `${call.method} ${call.path}`)).not.toContain(
        `POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`,
      );

      paypal.state.status = 'APPROVED';
      const completed = await completeCart(api, store, cartId);

      expect([completed.status, completed.data.type]).toEqual([200, 'order']);
    });

    it('captures on completion and refunds partially through the admin refund route', async () => {
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      const completed = await completeCart(api, store, cartId);
      expect(completed.data.type).toBe('order');
      const payment = await paymentOfCart(getContainer(), cartId);
      expect([payment.captured_at, payment.data?.['capture_id']]).toEqual([expect.any(Date), 'CAP1']);
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = (call) => ({
        status: 201,
        body: { id: 'REF1', status: 'COMPLETED', amount: JSON.parse(call.body ?? '{}').amount },
      });

      const refunded = await api.post(
        `/admin/payments/${payment.id}/refund`,
        { amount: 30 },
        { headers: await loginAsAdmin(api, getContainer()) },
      );

      expect(refunded.status).toBe(200);
      const refundCall = paypal.calls.find((call) => call.path === '/v2/payments/captures/CAP1/refund');
      expect(JSON.parse(refundCall?.body ?? '{}').amount).toEqual({ value: '30.00', currency_code: 'EUR' });
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([30]);
      expect(after.data?.['paypal_refund_ids']).toEqual(['REF1']);
    });
  },
});
