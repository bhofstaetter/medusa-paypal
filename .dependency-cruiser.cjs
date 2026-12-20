// @ts-check
const { boundaries } = require('./.guardrails/dependency-cruiser.cjs');

const API = '^src/api/';
const ADMIN = '^src/admin/';
const JOBS = '^src/jobs/';
const SUBSCRIBERS = '^src/subscribers/';
const WORKFLOW_HOOKS = '^src/workflows/hooks/';
const STOREFRONT = '^storefront/';
const INTEGRATION_TESTS = '^integration-tests/';
const EXAMPLE_BACKEND = '^examples/backend/';
const EXAMPLE_STOREFRONT = '^examples/storefront/';
const RELEASE_SCRIPTS = '^[.]github/';

// entrypoints (files in the module root, _testing.ts included) of one module under a moduleRoots folder
const entrypointsOf = (/** @type {string} */ module) => `^src/${module}/[^/]+$`;
const PAYPAL_PROVIDER = entrypointsOf('providers/paypal');
const PAYMENT_LINKS = entrypointsOf('workflows/payment-links');
const PAYPAL_CHECKOUT = entrypointsOf('workflows/paypal-checkout');
const PAYPAL_NOTIFICATIONS = entrypointsOf('workflows/paypal-notifications');
const PAYPAL_RECONCILIATION = entrypointsOf('workflows/paypal-reconciliation');

const config = boundaries({
  groups: [
    {
      comment: 'Medusa API routes and middlewares (route.ts, middlewares.ts)',
      path: API,
      mayImport: [PAYPAL_PROVIDER, PAYMENT_LINKS, PAYPAL_CHECKOUT, PAYPAL_RECONCILIATION],
    },
    { comment: 'Medusa admin extension (browser bundle): widgets, settings page, i18n', path: ADMIN, mayImport: [] },
    {
      comment: 'Medusa scheduled jobs',
      path: JOBS,
      mayImport: [PAYPAL_PROVIDER, PAYPAL_CHECKOUT, PAYPAL_RECONCILIATION],
    },
    {
      comment: 'Medusa event subscribers',
      path: SUBSCRIBERS,
      mayImport: [PAYPAL_PROVIDER, PAYMENT_LINKS, PAYPAL_NOTIFICATIONS, PAYPAL_RECONCILIATION],
    },
    { comment: 'handlers for hooks of Medusa core workflows', path: WORKFLOW_HOOKS, mayImport: [PAYPAL_CHECKOUT] },
    { comment: 'published React component, package.json exports "./storefront"', path: STOREFRONT, mayImport: [] },
    {
      comment: 'integration tests: the example backend as a real Medusa app against Postgres',
      path: INTEGRATION_TESTS,
      mayImport: [PAYPAL_PROVIDER],
      tests: true,
    },
    { comment: 'example Medusa app that installs the plugin', path: EXAMPLE_BACKEND, mayImport: [] },
    { comment: 'example storefront code for shops to copy', path: EXAMPLE_STOREFRONT, mayImport: [] },
    { comment: 'release script of the GitHub release workflow', path: RELEASE_SCRIPTS, mayImport: [] },
  ],
  buildOutputs: [
    // output of medusa plugin:build (script build): node_modules/@medusajs/framework/dist/build-tools/compiler.js:54
    '^[.]medusa/',
    // Claude Code keeps worktree copies of the repo in .claude/worktrees (.git/info/exclude); .claude/ holds no code of
    // its own, and the copies (8 million files locally) stall the cruise and would report every file twice
    '^[.]claude/',
  ],
});

// geparkt (43): not-in-allowed (.dependency-cruiser-known-violations.json, lint:boundaries runs with --ignore-known)
// geparkt (1): no-circular (.dependency-cruiser-known-violations.json)
module.exports = {
  ...config,
  forbidden: [
    ...(config.forbidden ?? []),
    {
      name: 'no-direct-database-access',
      comment:
        'Code reaches data only through Medusa: query and module services from the container. The plugin defines no data model, so no file with domain-named data methods may import the ORM or the database driver.',
      severity: 'error',
      from: { path: '^src/', pathNot: '/__tests__/' },
      to: {
        path: [
          '(^|/)node_modules/(?:@mikro-orm|pg|knex)/',
          '(^|/)node_modules/@medusajs/framework/dist/(?:deps/(?:mikro-orm|pg)|database/)',
        ],
        dependencyTypesNot: ['type-only'],
      },
    },
  ],
};
