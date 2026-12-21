import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: [
      'src/providers/paypal/__tests__/**/*.test.ts',
      'src/jobs/**/*.test.ts',
      'src/subscribers/**/*.test.ts',
      'src/shared/**/*.test.ts',
      'src/workflows/*/__tests__/*.test.ts',
    ],
    testTimeout: 60_000,
    clearMocks: true,
  },
});
