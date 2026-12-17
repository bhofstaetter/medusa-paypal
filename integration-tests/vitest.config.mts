import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // medusaIntegrationTestRunner calls describe, beforeAll etc. as Jest globals
    globals: true,
    include: ['integration-tests/**/*.test.ts'],
    setupFiles: ['integration-tests/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
