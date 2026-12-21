import type { ICachingModuleService, ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { reconcilePayPalPayments } from '../.medusa/server/src/workflows/paypal-reconciliation';
import {
  findPayPalSessionsByPayPalIds,
  findPayPalSessionsToReconcile,
} from '../.medusa/server/src/workflows/paypal-reconciliation/lib/sessions';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { apiOf, completionBody, orderBody } from './http';

const HOUR_MS = 60 * 60 * 1000;

// The selection's filters (relation filter on the payment, $or of hour ranges, canceled orders across the link) in Postgres
medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('selects a captured session while recent, in its hour of the week and after its order is canceled', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      const query = container.resolve(ContainerRegistrationKeys.QUERY);
      const { data } = await query.graph({
        entity: 'payment_session',
        fields: ['created_at'],
        filters: { id: session.id },
      });
      const [row] = z.tuple([z.object({ created_at: z.date() })], z.unknown()).parse(data);
      const createdAt = row.created_at.getTime();
      const selectedAt = async (ms: number) =>
        (await findPayPalSessionsToReconcile(query, new Date(ms))).some(({ id }) => id === session.id);
      // Medusa books the capture of a completed cart as an order transaction with reference 'capture' (complete-cart.js)
      const [state] = await findPayPalSessionsByPayPalIds(query, [PAYPAL_ORDER_ID]);
      const captureIds = state?.payment?.capture_rows.map(({ id }) => id);
      expect({ count: captureIds?.length, order_capture_ids: state?.order_capture_ids }).toEqual({
        count: 1,
        order_capture_ids: captureIds,
      });

      const before = [
        await selectedAt(Date.now()),
        await selectedAt(createdAt + 48 * HOUR_MS),
        await selectedAt(createdAt + 168 * HOUR_MS),
        await selectedAt(createdAt + 169 * HOUR_MS),
      ];
      const { order } = orderBody.parse(await sessionsOfCart(container, cartId));
      await container.resolve(Modules.ORDER).cancel(order.id);
      const afterCancel = await selectedAt(Date.now() + 23 * HOUR_MS);
      const dayAfterCancel = await selectedAt(Date.now() + 25 * HOUR_MS);

      // Recent; captured, so no open authorization; this hour of the week a week later; the hour after;
      // canceled within the last 24 hours; no longer
      expect({ before, afterCancel, dayAfterCancel }).toEqual({
        before: [true, false, true, false],
        afterCancel: true,
        dayAfterCancel: false,
      });
    });

    it('finds a session by the PayPal ids Medusa stores and selects it hourly for 6 hours after a refund', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      const payment = await paymentOfCart(container, cartId);
      const headers = await loginAsAdmin(api, container);
      expect((await api.post(`/admin/payments/${payment.id}/refund`, { amount: 30 }, { headers })).status).toBe(200);
      const query = container.resolve(ContainerRegistrationKeys.QUERY);
      const found = async (paypalIds: string[]) =>
        (await findPayPalSessionsByPayPalIds(query, paypalIds)).map(({ id, paypal_ids, payment: paid }) => ({
          id,
          paypal_ids,
          refund_ids: paid?.refund_ids,
        }));
      const selectedAt = async (ms: number) =>
        (await findPayPalSessionsToReconcile(query, new Date(ms))).some(({ id }) => id === session.id);
      const sessionOf = { id: session.id, paypal_ids: [PAYPAL_ORDER_ID, 'CAP1'], refund_ids: ['REF1'] };
      // Session and capture 40 days old (not in this hour of the week), so that only the refund selects it
      const fortyDaysAgo = new Date(Date.now() - 40 * 24 * HOUR_MS);
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
      await pg('payment_session').where({ id: session.id }).update({ created_at: fortyDaysAgo });
      await pg('payment').where({ id: payment.id }).update({ created_at: fortyDaysAgo, captured_at: fortyDaysAgo });

      expect({
        byCapture: await found(['CAP1']),
        byOrder: await found([PAYPAL_ORDER_ID]),
        unknown: await found(['CAP9']),
        inSixHours: await selectedAt(Date.now() + 5 * HOUR_MS),
        afterSixHours: await selectedAt(Date.now() + 7 * HOUR_MS),
      }).toEqual({
        byCapture: [sessionOf],
        byOrder: [sessionOf],
        unknown: [],
        inSixHours: true,
        afterSixHours: false,
      });
    });

    // Runs with every locking provider; only CI's second run with LOCKING_POSTGRES=true (.github/workflows/ci.yml) can fail it:
    // there an acquire row of a dead owner would stop the run
    it('runs although a lock row of a dead run is left (a restart in the middle of a run)', async () => {
      const container = getContainer();
      await seedStore(container);
      fakePayPal();
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      // the second CI run (LOCKING_POSTGRES=true) must not fall back to another provider unnoticed
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Medusa's module keeps the id of its default provider
      const providerId = (locking as unknown as { defaultProviderId: string }).defaultProviderId;
      expect(process.env['LOCKING_POSTGRES'] === 'true' ? providerId : 'locking-postgres').toContain(
        'locking-postgres',
      );
      await locking.acquire('paypal-reconciliation', { ownerId: 'dead', expire: 1 });
      await new Promise((resolve) => setTimeout(resolve, 2500));

      await reconcilePayPalPayments(container, {});

      const cache = container.resolve<ICachingModuleService>(Modules.CACHING);
      expect(await cache.get({ key: 'paypal:reconciliation:last-run' })).toMatchObject({ succeeded: true });
    });
  },
});
