/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // vitest-runner 9.6.1 does not activate mutants inside functions under vitest 5.1.2 (all survive); the
  // command runner starts a fresh process per mutant in which __STRYKER_ACTIVE_MUTANT__ takes effect
  testRunner: 'command',
  commandRunner: { command: 'pnpm exec vitest run --bail 1 -c vitest.mutation.config.mts' },
  coverageAnalysis: 'off',
  mutate: [
    'src/providers/paypal/**/*.ts',
    'src/jobs/reconcile-paypal-payments.ts',
    'src/workflows/paypal-reconciliation/**/*.ts',
    'src/workflows/paypal-notifications/**/*.ts',
    '!src/**/__tests__/**',
    '!src/**/_testing.ts',
  ],
  reporters: ['html', 'json', 'clear-text', 'progress'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  tempDirName: '.stryker-tmp',
  concurrency: 8,
  timeoutMS: 30_000,
};
