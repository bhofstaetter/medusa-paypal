/* oxlint-disable typescript/no-unsafe-type-assertion, no-underscore-dangle -- reaches the private module container of the payment module */
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { createCart, fakePayPal, seedStore, startPayPalSession } from './helpers';

// Guard against the installed Medusa (see src/__tests__/medusa-internals.test.ts): the keys the plugin resolves by
// name must be registered in a real app, and the payment module must list the provider id the plugin assumes
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    it('registers every container key the plugin resolves', async () => {
      const container = getContainer();
      const keys = [
        Modules.LOCKING,
        Modules.CACHING,
        Modules.EVENT_BUS,
        Modules.NOTIFICATION,
        Modules.PAYMENT,
        ContainerRegistrationKeys.QUERY,
        ContainerRegistrationKeys.LOGGER,
        ContainerRegistrationKeys.CONFIG_MODULE,
      ];

      expect(keys.filter((key) => !container.hasRegistration(key))).toStrictEqual([]);
      const providers = await container
        .resolve<{ listPaymentProviders: () => Promise<{ id: string }[]> }>(Modules.PAYMENT)
        .listPaymentProviders();
      expect(providers.map(({ id }) => id)).toContain('pp_paypal_paypal');
    });

    // service.ts reads logger, event_bus and paymentSessionService from the module container of the payment module
    it('hands the providers a module container with the session service, which lists and updates as the provider calls it', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      fakePayPal();
      const session = await startPayPalSession(api, store, await createCart(api, store));
      const providers = (
        container.resolve(Modules.PAYMENT) as unknown as {
          paymentProviderService_: { __container__: Record<string, unknown> };
        }
      ).paymentProviderService_;
      const moduleContainer = providers.__container__ as {
        logger: unknown;
        event_bus: unknown;
        paymentSessionService: {
          list(filters: { id: string }, config: { select: string[] }): Promise<{ id: string }[]>;
          update(data: { id: string; data: Record<string, unknown> }): Promise<unknown>;
        };
      };
      const sessions = moduleContainer.paymentSessionService;

      await sessions.update({ id: session.id, data: { ...session.data, w4_marker: 'set' } });
      const { data } = await container
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'payment_session', fields: ['data'], filters: { id: session.id } });

      expect({
        keys: [moduleContainer.logger, moduleContainer.event_bus].map((value) => typeof value),
        found: (await sessions.list({ id: session.id }, { select: ['id'] })).map(({ id }) => id),
        missing: await sessions.list({ id: 'payses_missing' }, { select: ['id'] }),
        stored: data[0]?.data.w4_marker,
      }).toStrictEqual({ keys: ['object', 'object'], found: [session.id], missing: [], stored: 'set' });
    });
  },
});
