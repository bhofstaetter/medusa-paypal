import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { reconcilePayPalPayments } from '../.medusa/server/src/workflows/paypal-reconciliation';
import { recordedReply } from '../src/providers/paypal/_testing';
import { fakePayPal, loginAsAdmin, loginAsCustomer, seedStore } from './helpers';
import { apiOf } from './http';

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('answers an admin with the read-only PayPal status and refuses everyone else', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      paypal.routes['GET /v1/notifications/webhooks/WHTEST'] = recordedReply('webhook-lookup', 'get webhook');
      // The hourly job, run once, leaves its mark in Medusa's caching module
      await reconcilePayPalPayments(container, {});
      const before = paypal.calls.length;
      const forbidden = { validateStatus: () => true };
      const isoTime: unknown = expect.stringMatching(ISO_TIME);

      const anonymous = await api.get('/admin/paypal/status', forbidden);
      const storeKeyOnly = await api.get('/admin/paypal/status', { ...forbidden, headers: store.headers });
      const customer = await api.get('/admin/paypal/status', {
        ...forbidden,
        headers: { ...store.headers, ...(await loginAsCustomer(api, store)) },
      });
      const admin = await loginAsAdmin(api, container);
      const answered = await api.get('/admin/paypal/status', { headers: admin });
      const reloaded = await api.get('/admin/paypal/status', { headers: admin });

      expect({
        refused: [anonymous.status, storeKeyOnly.status, customer.status],
        refusedBodies: [anonymous.data, storeKeyOnly.data, customer.data],
        status: answered.status,
        body: answered.data,
        reloaded: reloaded.data,
        asked: paypal.calls
          .slice(before)
          .map(({ method, path }) => `${method} ${path.split('?')[0]}`)
          .toSorted(),
      }).toStrictEqual({
        refused: [401, 401, 401],
        refusedBodies: [{ message: 'Unauthorized' }, { message: 'Unauthorized' }, { message: 'Unauthorized' }],
        status: 200,
        body: {
          checked_at: isoTime,
          settings: {
            client_id: 'test-client-id',
            webhook_id: 'WHTEST',
            environment: 'sandbox',
            auto_capture: true,
            retrieve_fields: null,
            brand_name: null,
            soft_descriptor: null,
            disable_funding: null,
            return_url: null,
            cancel_url: null,
          },
          credentials: { state: 'ok' },
          webhook: {
            state: 'ok',
            url: 'https://example.com/paypal-webhook',
            subscribed: [
              'CHECKOUT.ORDER.APPROVED',
              'PAYMENT.AUTHORIZATION.CREATED',
              'PAYMENT.AUTHORIZATION.VOIDED',
              'PAYMENT.CAPTURE.COMPLETED',
              'PAYMENT.CAPTURE.PENDING',
              'PAYMENT.CAPTURE.REFUNDED',
              'PAYMENT.CAPTURE.REVERSED',
              'PAYMENT.CAPTURE.DECLINED',
              'PAYMENT.REFUND.PENDING',
              'PAYMENT.REFUND.FAILED',
              'CUSTOMER.DISPUTE.CREATED',
            ],
            missing: [],
          },
          transaction_search: { state: 'ok' },
          last_reconciliation: { state: 'ok', at: isoTime },
        },
        // The reload within 60 seconds comes from the cache
        reloaded: answered.data,
        asked: ['GET /v1/notifications/webhooks/WHTEST', 'GET /v1/reporting/transactions'],
      });
      expect(JSON.stringify(answered.data)).not.toContain('test-client-secret');
    });
  },
});
