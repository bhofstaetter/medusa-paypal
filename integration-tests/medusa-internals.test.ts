import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

// Guard against the installed Medusa (see src/__tests__/medusa-internals.test.ts): the keys the plugin resolves by
// name must be registered in a real app, and the payment module must list the provider id the plugin assumes
medusaIntegrationTestRunner({
  testSuite: ({ getContainer }) => {
    it('registers every container key the plugin resolves', async () => {
      const container = getContainer();
      const keys = [
        Modules.LOCKING,
        Modules.CACHE,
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
  },
});
