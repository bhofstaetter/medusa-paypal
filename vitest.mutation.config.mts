import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: [
      'src/providers/paypal/__tests__/**/*.test.ts',
      'src/jobs/**/*.test.ts',
      'src/subscribers/**/*.test.ts',
      'src/workflows/paypal-reconciliation/__tests__/*.test.ts',
      'src/workflows/paypal-notifications/__tests__/*.test.ts',
    ],
    testTimeout: 60_000,
  },
});
