import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // medusaIntegrationTestRunner calls describe, beforeAll etc. as Jest globals
    globals: true,
    include: ['integration-tests/**/*.test.ts'],
    setupFiles: ['integration-tests/setup.ts'],
    // Parallel apps on one Redis would take each other's queued events
    fileParallelism: !process.env['REDIS_URL'],
    // Each file's app opens its own pools; on a machine with many cores all files at once exceed Postgres' default of 100 connections
    maxWorkers: 8,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
