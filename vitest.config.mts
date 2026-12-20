import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
    testTimeout: 60_000,
    clearMocks: true,
    coverage: {
      // the module roots of checks.config.mjs and src/shared/
      include: ['src/workflows/**/*.{ts,tsx}', 'src/providers/**/*.{ts,tsx}', 'src/shared/**/*.{ts,tsx}'],
      exclude: [
        '**/__tests__/**',
        '**/_testing.{ts,tsx}',
        // hook handler files that only register a module's entrypoint with a Medusa workflow, no module (moduleRoots)
        'src/workflows/hooks/**',
      ],
      reporter: ['text-summary', 'html'],
      thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 },
    },
  },
});
