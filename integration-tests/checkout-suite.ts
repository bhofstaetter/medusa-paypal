import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import type { MedusaSuiteOptions } from '@medusajs/test-utils';
import { beforeEach } from 'vitest';

import { seedStore } from './helpers';
import type { Store } from './helpers';
import { apiOf } from './http';
import type { Api } from './http';

type CheckoutSuite = Pick<MedusaSuiteOptions, 'getContainer'> & { api: Api; store: Store };

// PAYPAL_AUTO_CAPTURE unset: the example backend creates PayPal orders with intent CAPTURE
export function checkoutSuite(tests: (suite: CheckoutSuite) => void) {
  medusaIntegrationTestRunner({
    testSuite: ({ api: runnerApi, getContainer }) => {
      const api = apiOf(runnerApi);
      const store: Store = {
        headers: { 'x-publishable-api-key': '' },
        regionId: '',
        variantId: '',
        shippingOptionId: '',
      };

      beforeEach(async () => {
        Object.assign(store, await seedStore(getContainer()));
      });

      tests({ api, getContainer, store });
    },
  });
}
