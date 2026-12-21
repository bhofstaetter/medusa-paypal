import type { IEventBusModuleService } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  createCart,
  eventually,
  fakePayPal,
  loggedFromNow,
  seedStore,
  startPayPalSession,
} from './helpers';
import { apiOf } from './http';

// With REDIS_URL set, the example backend runs Medusa's Redis event bus, workflow engine and locking
medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('raises the money alert when the capture webhook comes for a session another process deleted', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      // Deleted by another process: this process's provider must not know the session (Medusa deletes the row for good)
      await container
        .resolve(ContainerRegistrationKeys.PG_CONNECTION)('payment_session')
        .where({ id: session.id })
        .delete();
      const alerts: unknown[] = [];
      container
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .subscribe('paypal.alert', (event) => Promise.resolve(void alerts.push(event.data)), {
          subscriberId: 'test-paypal-alert',
        });
      const logged = loggedFromNow();
      paypal.state.status = 'COMPLETED';
      paypal.state.payments = { captures: [paypal.capture()] };

      const event = paypal.captureEvent('WH-1');
      const hook = await api.post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });
      expect(hook.status).toBe(200);

      const [alert] = await eventually(() => Promise.resolve(alerts.length > 0 ? alerts : undefined));
      expect(alert).toEqual({
        kind: 'money-for-deleted-session',
        reference: PAYPAL_ORDER_ID,
        ids: { session_id: session.id, resource_id: 'CAP1' },
        amount: { currency_code: 'EUR', value: '110.00' },
      });
      const errors = await eventually(() => Promise.resolve(logged('error').length > 0 ? logged('error') : undefined));
      expect(errors).toEqual([expect.stringMatching(/^\[paypal\] ALERT deleted-session /)]);
    });
  },
});
