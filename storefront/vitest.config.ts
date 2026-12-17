import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'medusa-paypal-storefront',
    include: ['**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    // Testing Library räumt das DOM nur mit globalem afterEach automatisch auf
    globals: true,
    clearMocks: true,
  },
});
