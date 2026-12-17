import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'medusa-paypal-storefront',
    include: ['**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    // Testing Library cleans up the DOM automatically only with a global afterEach
    globals: true,
    clearMocks: true,
  },
});
