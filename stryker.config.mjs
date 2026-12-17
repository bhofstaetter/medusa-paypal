/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // vitest-runner 9.6.1 aktiviert unter vitest 5.1.2 keine Mutanten innerhalb von Funktionen (alle überleben); der
  // command-runner startet je Mutant einen frischen Prozess, in dem __STRYKER_ACTIVE_MUTANT__ greift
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
