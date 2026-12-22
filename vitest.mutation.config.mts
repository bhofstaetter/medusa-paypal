import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'medusa-paypal',
          globals: true,
          include: [
            'src/providers/paypal/__tests__/**/*.test.ts',
            'src/admin/**/*.test.{ts,tsx}',
            'src/api/**/*.test.ts',
            'src/jobs/**/*.test.ts',
            'src/subscribers/**/*.test.ts',
            'src/shared/**/*.test.ts',
            'src/workflows/*/__tests__/*.test.ts',
          ],
          testTimeout: 60_000,
          clearMocks: true,
        },
      },
      'storefront/vitest.config.ts',
    ],
  },
});
