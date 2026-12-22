# Contributing

For developers who work on the plugin itself: local checks, the test layers, recorded PayPal answers, mutation tests and
releases. To use the plugin in a shop, start with [Setup](setup.md).

## Local checks

To work on the plugin itself, use the Node version from `.node-version` (CI also runs 22 and 24) and the pnpm version
from `packageManager`, then run `pnpm install` and `pnpm run check`, which runs every script listed under `check` in
`package.json` (format, build, lint and structure checks, typecheck, tests, copied code). No database or Docker is
needed.

## Test layers

| Layer                         | Command                     | Runs in CI  | What it covers                                                                                              |
| ----------------------------- | --------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| Unit tests                    | `pnpm run test`             | yes         | Three vitest runs: `src/`, then `storefront/` and `examples/storefront/` in jsdom                           |
| Integration tests             | `pnpm run test:integration` | yes         | The example backend as a real Medusa app against Postgres, PayPal's HTTP API stubbed                        |
| Recorded answers, PayPal spec | part of `pnpm run test`     | yes         | PayPal answers from the sandbox, checked against PayPal's OpenAPI files ([below](#recorded-paypal-answers)) |
| Mutation tests                | `pnpm run test:mutation`    | no, by hand | How many changes to the code the unit tests notice ([below](#mutation-tests))                               |

`src/__tests__/medusa-internals.test.ts` and `integration-tests/medusa-internals.test.ts` guard the details of the
installed Medusa that the plugin relies on without a public API (export names, hook and step ids, lock keys, the text of
a lock conflict, routes); when one fails after a Medusa update, fix the plugin code that names the detail. The bindings
that remain, each with its guard test, are listed in
[Remaining Medusa internals](reference.md#remaining-medusa-internals).

The lint rules in `.oxlintrc.json` keep shipped code (`src/`, `storefront/`, `examples/`) on Medusa's public entry
points: an import of `@medusajs/*/dist` or `@medusajs/*/src` is an error, and so are the global `require` and
`createRequire` from `node:module` or `module`. Files named `*.test.*` and `_testing.*` are exempt, because the guard
tests read Medusa's `dist` files on purpose.

`pnpm run test` is `vitest run --coverage && vitest run --root storefront && vitest run --root examples/storefront`. The
first run fails when lines, functions, branches or statements are covered below 90 % (`vitest.config.mts`). Each run
ends with a summary line `Tests <n> passed (<n>)`; the three numbers together are the count of executed tests.
`pnpm exec vitest list` (with `--root storefront` or `--root examples/storefront` for the other runs) names the tests,
but prints a test written with `it.each` once, as its template, so it shows fewer lines than tests run.

The CI workflow (`.github/workflows/ci.yml`) runs on every push to any branch:

- `check`, on Node 22, 24 and 26: `pnpm run check`, the same command as [locally](#local-checks).
- `integration`, on the Node version from `.node-version`, with the services `postgres:17` and `redis:8`:
  `pnpm run test:integration` without Redis, then `payment-link`, `reconciliation` and `authorization-void` again with
  `LOCKING_POSTGRES=true`, then the test file `webhook-retry` again and the test files `processes` and
  `medusa-internals` with `REDIS_URL` set. It runs twice (matrix `medusa: [lowest, latest]`): on the lowest supported
  Medusa (the pinned devDependencies, 2.24.1, frozen lockfile) and on the newest published one, where a step first sets
  every `@medusajs/*` package except `@medusajs/ui` to the version `npm view @medusajs/medusa version` reports (2.25.0
  when this was written).

## Integration tests

`pnpm run test:integration` builds the plugin and runs checkout, webhook, payment link and reconciliation flows
(`integration-tests/`) against a real Medusa app, the example backend, with only PayPal's HTTP API stubbed. It needs a
Postgres server; the runner creates and drops its own databases. Connection settings come from `DB_HOST`, `DB_PORT`,
`DB_USERNAME` and `DB_PASSWORD` (defaults `localhost`, `5432`, `postgres`, no password), for example:

```bash
docker run -d --name medusa-paypal-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:17
DB_PASSWORD=postgres pnpm run test:integration
```

With `REDIS_URL` set, the example backend runs Medusa's Redis event bus, workflow engine, caching and locking, as
several backend processes would. With `LOCKING_POSTGRES=true` it runs Medusa's Postgres locking provider instead of the
in-memory or the Redis one. The CI runs the test files `payment-link*`, `reconciliation` and `authorization-void*` once
more with it (a step before the `webhook-retry` step); three tests there (a lock row of a dead owner, the lock of the
payment link, a webhook refused the session of a running reconciliation) are written for that provider. Otherwise only
`processes` sets the switch, by itself. With `REDIS_URL` the test files run one after another, without it up to 8 at a
time. `webhook-retry` checks with Redis that Medusa runs a failed webhook again and the order is placed once, and
without Redis that the webhook is dropped.

`processes` runs only with `REDIS_URL`. It starts two servers and two workers as separate processes
(`medusa-process.mts`, started by `medusa-processes.ts`) against the database of the test and one Redis, first with the
Redis and then with the Postgres locking provider, and lets them meet: two completions of one cart, a completion and a
webhook, two refunds (also of a canceled order), a refund and the hourly run, two hourly runs. With the Postgres
provider the processes get the `lock_timeout` that [Setup](setup.md#postgres-locking-with-several-processes) asks for;
without it the last race fails. The PayPal calls of all processes reach `fakePayPal()` in the test process, which holds
back the answer of the first one until the second one asks for the lock (between two hourly runs: until the second one
ended), so the overlap does not depend on timing. The processes write their log to the `LOG_FILE` of the test
(`medusa-paypal-integration-<pid>.log` in the temporary folder). The file takes about a minute:

```bash
docker run -d --name medusa-paypal-redis -p 127.0.0.1:6379:6379 redis:8
pnpm run build
DB_PASSWORD=postgres REDIS_URL=redis://localhost:6379 \
  pnpm exec vitest run --config integration-tests/vitest.config.mts processes
```

The tests empty that Redis (`FLUSHALL`), so never point `REDIS_URL` at one that something else uses.

## Recorded PayPal answers

Tests read PayPal answers recorded from the PayPal sandbox in `src/providers/paypal/__tests__/recordings/*.json` through
`recorded.ts` (by recording and step, or by state such as `recordedCapture('PARTIALLY_REFUNDED')`). States the sandbox
cannot produce for an order of ours (a `PENDING` capture, a chargeback row, a valid webhook signature) live in
`unrecordable.ts`, the file for hand-written PayPal answers, each with the reason, most built on a recorded object.
Tests outside the provider import both through `src/providers/paypal/_testing.ts`. Only the admin tests read a copy,
`src/admin/__tests__/recorded-breakdowns.json`; `src/__tests__/recorded-breakdowns.test.ts` fails when it differs from
the recording, so update it after a new recording. A test checks every recording for secrets, emails and account ids,
and against PayPal's spec snapshot. `handwritten-payloads.test.ts` checks single lines for keys of a PayPal payload: an
order with purchase units (`purchase_units: [{`), a payment list (`captures`, `authorizations` or `refunds: [{ id:`), a
webhook event (`event_type: 'PAYMENT.`, `CHECKOUT.`, `CUSTOMER.` or `RISK.`), a fee breakdown, a signature answer
(`verification_status:`) or a Transaction Search row (`transaction_event_code:`). It reads `*.test.ts(x)` and
`_testing.ts` files under `src/` and `integration-tests/` and every `.ts` file directly in `integration-tests/`, skips
the folders `recorder`, `recordings` and `spec`, and exempts `recorded.ts`, `unrecordable.ts`, `recordings.test.ts` and
itself. A payload written without these keys passes it.

The spec snapshot is PayPal's OpenAPI files in `src/providers/paypal/__tests__/spec/`: orders, payments, webhooks and
Transaction Search. `SOURCE.json` names the repository, the commit and a SHA-256 hash per file, and
`paypal-schema.test.ts` fails if a file no longer matches its hash.

To record again, set the sandbox credentials of a REST app and of a sandbox buyer account, then run all scenarios or
one:

```bash
export PAYPAL_CLIENT_ID=... PAYPAL_CLIENT_SECRET=... PAYPAL_WEBHOOK_ID=... # webhook of that app
export PAYPAL_BUYER_EMAIL=... PAYPAL_BUYER_PASSWORD=... # sandbox personal account, approves the orders
pnpm exec playwright install chromium # once
pnpm fixtures:record                  # all scenarios
pnpm fixtures:record capture-order    # scenario files whose name contains "capture-order"
```

Each scenario (`src/providers/paypal/__tests__/recorder/*.record.ts`) runs the plugin's own client and provider against
the sandbox, approves orders as the buyer (`guest-card`: as a guest with a random test card) in a headless browser and
rewrites its recording. Ids, people and accounts are replaced by fixed placeholders and most times are moved to a fixed
date, so `git diff` of the recordings afterwards shows only what PayPal changed; a test that fails then points to a
change of PayPal's API. The buyer's login is kept in `~/.cache/medusa-paypal-recorder/buyer-state.json`
(`PAYPAL_BUYER_STATE`); the sandbox locks the buyer's login after too many attempts ("maximum number of attempts
reached"), so each scenario submits the password at most once. Webhook events come from the app's event list
(`GET /v1/notifications/webhooks-events`), events the sandbox cannot cause from PayPal's simulator. PayPal posts the
events the scenarios cause to every webhook URL of the app
([PayPal docs](https://developer.paypal.com/api/rest/webhooks/)); use an app whose webhooks no running shop depends on.

Opening a dispute through the API needs the scope `DISPUTE_CREATE`, which only PayPal can enable
([PayPal docs](https://developer.paypal.com/platforms/disputes/integrate-disputes)). For the `dispute-hold` recording,
open one as the sandbox buyer in PayPal's Resolution Center on an order the plugin captured, then run
`pnpm fixtures:record dispute-hold` with `PAYPAL_DISPUTED_ORDER_ID` (that order) and `PAYPAL_DISPUTE_EVENT_ID` (its
`CUSTOMER.DISPUTE.CREATED` event) set; without `PAYPAL_DISPUTED_ORDER_ID` the scenario is skipped.

## Mutation tests

`pnpm run test:mutation` runs Stryker with `stryker.config.mjs`. It changes the code in small ways (mutants) and runs
the tests of `vitest.mutation.config.mts` against each mutant, in a fresh process
(`pnpm exec vitest run --bail 1 -c vitest.mutation.config.mts`), 8 at a time.

- Mutated: `src/providers/**`, `src/workflows/**` (without `hooks/`), `src/shared/**`, `src/admin/**`, `src/api/**`,
  `src/subscribers/**`, `src/jobs/reconcile-paypal-payments.ts` and the component in `storefront/`, without `__tests__`
  and `_testing.ts`.
- Reports: `reports/mutation/mutation.html` and `reports/mutation/mutation.json`.
- Threshold: `thresholds.break` in `stryker.config.mjs` is 80; a lower score fails the run.
- `pnpm run test:mutation:changed` mutates only the files changed against `MUTATION_BASE` (default `origin/main`).
- CI runs neither; both run only by hand, and neither runs before a release.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `fix:` or `perf:` makes a patch
release, `feat:` a minor one, `feat!:` or a `BREAKING CHANGE:` footer a major one; `chore:`, `docs:`, `ci:`, `test:` and
`refactor:` release nothing. Every push or merge to `main` runs the release workflow, which publishes the next version
to npm after the owner's approval and creates the GitHub release with notes from these messages.

Before publishing, the release workflow (`.github/workflows/release.yml`) runs `format:check`, `build`, `lint`,
`typecheck`, `test` and the integration tests against `postgres:17` once, on the Node version from `.node-version`,
without Redis, so `processes` and the Redis cases of `webhook-retry` and `medusa-internals` do not run there. It then
packs the package and publishes that file in a separate job in the GitHub environment `npm`.
