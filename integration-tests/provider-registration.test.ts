import { resolve } from 'node:path';

import { logger } from '@medusajs/framework/logger';
import { moduleLoader, registerMedusaModule } from '@medusajs/framework/modules-sdk';
import type { ConfigModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { describe, expect, it } from 'vitest';

import { fakePayPal, loginAsAdmin } from './helpers';
import { apiOf } from './http';
import { runReconciliationJob } from './reconciliation-job.mts';

const PAYPAL = '@bhofstaetter/medusa-paypal/providers/paypal';
const PAYPAL_BY_PATH = resolve('node_modules/@bhofstaetter/medusa-paypal/.medusa/server/src/providers/paypal');
const STRIPE = { resolve: '@medusajs/medusa/payment-stripe', options: { apiKey: 'test' } };
const options = { client_id: 'id', client_secret: 'secret', webhook_id: 'wh' };

const ProvidersOption = z.object({ providers: z.tuple([z.looseObject({ id: z.literal('paypal') })]) });

describe("start of Medusa's payment module with a wrong PayPal entry", () => {
  it.each([
    ['without id', { resolve: PAYPAL, options }, 'found no id'],
    ['with another id', { resolve: PAYPAL, id: 'shop', options }, 'found id "shop"'],
    ['with an empty id', { resolve: PAYPAL, id: '', options }, 'found id ""'],
    ['without id, resolved by a path', { resolve: PAYPAL_BY_PATH, options }, 'found no id'],
  ])('stops for an entry %s', async (_name, entry, found) => {
    await expect(
      moduleLoader({
        container: createMedusaContainer(),
        logger,
        moduleResolutions: registerMedusaModule({
          moduleKey: Modules.PAYMENT,
          moduleDeclaration: {
            scope: 'internal',
            resolve: '@medusajs/medusa/payment',
            options: { providers: [STRIPE, entry] },
          },
        }),
      }),
    ).rejects.toThrow(`Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); ${found}`);
  });
});

medusaIntegrationTestRunner({
  hooks: {
    beforeServerStart: (container) => {
      const payment = container.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE).modules?.[
        Modules.PAYMENT
      ];
      const paymentOptions = typeof payment === 'object' ? payment.options : undefined;
      const [paypal] = ProvidersOption.parse(paymentOptions).providers;
      Object.assign(paymentOptions ?? {}, {
        providers: [STRIPE, { ...STRIPE, id: 'paypal' }, { ...paypal, resolve: PAYPAL_BY_PATH }],
      });
      return Promise.resolve();
    },
  },
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);

    it('starts and finds PayPal, resolved by a path, behind a provider without id and one of another plugin with id paypal', async () => {
      const container = getContainer();
      const paypal = fakePayPal();
      const headers = await loginAsAdmin(api, container);

      const providers = await container.resolve(Modules.PAYMENT).listPaymentProviders();
      await runReconciliationJob(container);
      const jobCalls = paypal.calls.length;
      const status = await api.get('/admin/paypal/status', { headers });

      expect(providers.map(({ id }) => id)).toEqual(
        expect.arrayContaining(['pp_stripe', 'pp_stripe_paypal', 'pp_paypal_paypal']),
      );
      expect(jobCalls).toBeGreaterThan(0);
      expect(status.data).toMatchObject({ settings: { client_id: 'test-client-id', webhook_id: 'WHTEST' } });
    });
  },
});
