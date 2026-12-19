import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The plugin's storefront entry is built to dist; the tests use its source
    alias: {
      '@bhofstaetter/medusa-paypal/storefront': fileURLToPath(
        new URL('../../storefront/PayPalPayment.tsx', import.meta.url),
      ),
    },
  },
  test: {
    name: 'medusa-paypal-example-storefront',
    include: ['**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    // Testing Library cleans up the DOM automatically only with a global afterEach
    globals: true,
    clearMocks: true,
  },
});
