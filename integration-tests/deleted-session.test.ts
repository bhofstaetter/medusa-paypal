import type {
  IEventBusModuleService,
  IPaymentModuleService,
  IPaymentProvider,
  Logger,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it, vi } from 'vitest';

import PayPalProviderService from '../.medusa/server/src/providers/paypal/service';
import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  createCart,
  eventually,
  fakePayPal,
  seedStore,
  startPayPalSession,
} from './helpers';

type ProviderService = { __container__: object; retrieveProvider: (id: string) => IPaymentProvider };

// A second backend process (or this one after a restart): same database, a provider instance of its own
function anotherProcess(payment: IPaymentModuleService): void {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, no-underscore-dangle -- the module keeps its providers private
  const providers = (payment as unknown as { paymentProviderService_: ProviderService }).paymentProviderService_;
  const other = new PayPalProviderService(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, no-underscore-dangle -- the module container every provider gets
    providers.__container__ as ConstructorParameters<typeof PayPalProviderService>[0],
    {
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      webhook_id: 'WHTEST',
    },
  );
  vi.spyOn(providers, 'retrieveProvider').mockReturnValue(other);
}

// With REDIS_URL set, the example backend runs Medusa's Redis event bus, workflow engine and locking
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    it('raises the money alert when another process receives the capture webhook of a deleted session', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
      paypal.state.status = 'APPROVED';
      await payment.deletePaymentSession(session.id);
      anotherProcess(payment);
      const alerts: unknown[] = [];
      container
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .subscribe('paypal.alert', async (event) => void alerts.push(event.data), {
          subscriberId: 'test-paypal-alert',
        });
      const errors = vi.spyOn(container.resolve<Logger>(ContainerRegistrationKeys.LOGGER), 'error');
      // The buyer's capture raced the deletion: PayPal holds the money of the deleted session
      paypal.state.status = 'COMPLETED';
      paypal.state.payments = { captures: [{ id: 'CAP1', status: 'COMPLETED', amount: paypal.amount() }] };

      const event = {
        id: 'WH-1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          id: 'CAP1',
          status: 'COMPLETED',
          amount: paypal.amount(),
          custom_id: session.id,
          supplementary_data: { related_ids: { order_id: PAYPAL_ORDER_ID } },
        },
      };
      const hook = await api.post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });
      expect(hook.status).toBe(200);

      const [alert] = await eventually(async () => (alerts.length > 0 ? alerts : undefined));
      expect(alert).toEqual({
        kind: 'money-for-deleted-session',
        reference: PAYPAL_ORDER_ID,
        ids: { session_id: session.id, resource_id: 'CAP1' },
        amount: { currency_code: 'EUR', value: '110.00' },
      });
      expect(errors.mock.calls.map(([message]) => message)).toEqual([
        expect.stringMatching(/^\[paypal\] ALERT deleted-session /),
      ]);
    });
  },
});
