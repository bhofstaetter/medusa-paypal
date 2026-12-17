import { defineConfig } from 'vitest/config';

// pnpm fixtures:record [name]: runs the scenarios against the PayPal sandbox and rewrites ../recordings/<name>.json
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['*.record.ts'],
    testTimeout: 600_000,
    // Each scenario opens its own browser for the buyer approval; a few at once keep PayPal's rate limits
    maxWorkers: 3,
  },
});
