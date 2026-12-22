/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // vitest-runner 9.6.1 does not activate mutants inside functions under vitest 5.1.2 (all survive); the
  // command runner starts a fresh process per mutant in which __STRYKER_ACTIVE_MUTANT__ takes effect
  testRunner: 'command',
  commandRunner: { command: 'pnpm exec vitest run --bail 1 -c vitest.mutation.config.mts' },
  coverageAnalysis: 'off',
  // the module roots of checks.config.mjs and src/shared/ like coverage in vitest.config.mts, plus the routes, the
  // admin extension, the subscribers, the job and the published storefront component
  mutate: [
    'src/providers/**/*.{ts,tsx}',
    'src/workflows/**/*.{ts,tsx}',
    'src/shared/**/*.{ts,tsx}',
    'src/admin/**/*.{ts,tsx}',
    'src/api/**/*.ts',
    'src/jobs/reconcile-paypal-payments.ts',
    'src/subscribers/**/*.ts',
    'storefront/*.{ts,tsx}',
    '!storefront/vitest.config.ts',
    // hook handler files that only register a module's entrypoint with a Medusa workflow, no module (moduleRoots)
    '!src/workflows/hooks/**',
    '!src/**/__tests__/**',
    '!src/**/_testing.{ts,tsx}',
  ],
  thresholds: { high: 90, low: 80, break: 80 },
  reporters: ['html', 'json', 'clear-text', 'progress'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  tempDirName: '.stryker-tmp',
  concurrency: 8,
  timeoutMS: 30_000,
};
