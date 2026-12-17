import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { findPayPalSessionsToReconcile } from '../.medusa/server/src/workflows/paypal-reconciliation/lib/sessions';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  fakePayPal,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';

const HOUR_MS = 60 * 60 * 1000;

// The selection's filters (relation filter on the payment, $or of hour ranges, canceled orders across the link) in Postgres
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    it('selects a captured session while recent, in its hour of the week and after its order is canceled', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect((await completeCart(api, store, cartId)).data.type).toBe('order');
      const query = container.resolve(ContainerRegistrationKeys.QUERY);
      const { data } = await query.graph({
        entity: 'payment_session',
        fields: ['created_at'],
        filters: { id: session.id },
      });
      const createdAt = new Date(data[0].created_at).getTime();
      const selectedAt = async (ms: number) =>
        (await findPayPalSessionsToReconcile(query, new Date(ms))).some(({ id }) => id === session.id);

      const before = [
        await selectedAt(Date.now()),
        await selectedAt(createdAt + 48 * HOUR_MS),
        await selectedAt(createdAt + 168 * HOUR_MS),
        await selectedAt(createdAt + 169 * HOUR_MS),
      ];
      const { order } = await sessionsOfCart(container, cartId);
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
  },
});
