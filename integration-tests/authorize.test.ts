import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { authorizationAged } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  startPayPalSession,
} from './helpers';

// Read by examples/backend/medusa-config.ts when the runner loads it: PayPal orders get intent AUTHORIZE
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    it('authorizes on completion, captures from the admin and refunds partially', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      expect(JSON.parse(paypal.calls[0]?.body ?? '{}').intent).toBe('AUTHORIZE');
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
        paypal.state.status = 'COMPLETED';
        paypal.state.payments = { authorizations: [{ ...authorizationAged('AUTH1', 0), amount: paypal.amount() }] };
        return { status: 201, body: paypal.orderBody() };
      };
      const completed = await completeCart(api, store, cartId);
      expect([completed.status, completed.data.type]).toEqual([200, 'order']);
      const authorized = await paymentOfCart(getContainer(), cartId);
      expect([authorized.captured_at, authorized.data.authorization_id]).toEqual([null, 'AUTH1']);
      paypal.routes['POST /v2/payments/authorizations/AUTH1/capture'] = () => ({
        status: 201,
        body: { id: 'CAP1', status: 'COMPLETED', amount: paypal.amount() },
      });
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = (call) => ({
        status: 201,
        body: { id: 'REF1', status: 'COMPLETED', amount: JSON.parse(call.body ?? '{}').amount },
      });
      const headers = await loginAsAdmin(api, getContainer());

      const captured = await api.post(`/admin/payments/${authorized.id}/capture`, {}, { headers });
      paypal.state.payments = { captures: [{ id: 'CAP1', status: 'COMPLETED', amount: paypal.amount() }] };
      const refunded = await api.post(`/admin/payments/${authorized.id}/refund`, { amount: 30 }, { headers });

      expect([captured.status, refunded.status]).toEqual([200, 200]);
      const after = await paymentOfCart(getContainer(), cartId);
      expect(after.captured_at).toEqual(expect.any(Date));
      expect(after.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: 'CAP1', paypal_refund_ids: ['REF1'] });
      expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([30]);
    });
  },
});
