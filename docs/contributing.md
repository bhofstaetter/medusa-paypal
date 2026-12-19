# Contributing

For developers who work on the plugin itself: local checks, the test layers, recorded PayPal answers, mutation tests and
releases. To use the plugin in a shop, start with [Setup](setup.md).

## Local checks

To work on the plugin itself, use the Node version from `.node-version` (CI also runs 22 and 24) and the pnpm version
from `packageManager`, then run `pnpm install` and `pnpm run check` (format, build, lint, typecheck, tests). No database
or Docker is needed.

## Test layers

| Layer                         | Command                     | Runs in CI | What it covers                                                                                              |
| ----------------------------- | --------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------- |
| Unit tests                    | `pnpm run test`             | yes        | Three vitest runs: `src/`, then `storefront/` and `examples/storefront/` in jsdom                           |
| Integration tests             | `pnpm run test:integration` | yes        | The example backend as a real Medusa app against Postgres, PayPal's HTTP API stubbed                        |
| Recorded answers, PayPal spec | part of `pnpm run test`     | yes        | PayPal answers from the sandbox, checked against PayPal's OpenAPI files ([below](#recorded-paypal-answers)) |
| Mutation tests                | `pnpm run test:mutation`    | no         | How many changes to the code the unit tests notice ([below](#mutation-tests))                               |

`pnpm run test` is `vitest run && vitest run --root storefront && vitest run --root examples/storefront`. To list the
tests of each run, use `pnpm exec vitest list`, `pnpm exec vitest list --root storefront` and
`pnpm exec vitest list --root examples/storefront`.

The CI workflow (`.github/workflows/ci.yml`) runs on every push to any branch:

- `check`, on Node 22, 24 and 26: `format:check`, `build`, `lint`, `typecheck` and `test`.
- `integration`, on the Node version from `.node-version`, with the services `postgres:17` and `redis:8`:
  `pnpm run test:integration` without Redis, then the test file `webhook-retry` again with `REDIS_URL` set.

## Integration tests

`pnpm run test:integration` builds the plugin and runs checkout, webhook, payment link and reconciliation flows
(`integration-tests/`) against a real Medusa app, the example backend, with only PayPal's HTTP API stubbed. It needs a
Postgres server; the runner creates and drops its own databases. Connection settings come from `DB_HOST`, `DB_PORT`,
`DB_USERNAME` and `DB_PASSWORD` (defaults `localhost`, `5432`, `postgres`, no password), for example:

```bash
docker run -d --name medusa-paypal-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:17
DB_PASSWORD=postgres pnpm run test:integration
```

With `REDIS_URL` set, the example backend runs Medusa's Redis event bus, workflow engine and locking, as several backend
processes would. The test files then run one after another. `webhook-retry` checks with Redis that Medusa runs a failed
webhook again and the order is placed once, and without Redis that the webhook is dropped.

## Recorded PayPal answers

Tests read PayPal answers recorded from the PayPal sandbox in `src/providers/paypal/__tests__/recordings/*.json` through
`recorded.ts` (by recording and step, or by state such as `recordedCapture('PARTIALLY_REFUNDED')`). States the sandbox
cannot produce for an order of ours (a `PENDING` capture, a chargeback row, a valid webhook signature) live in
`unrecordable.ts`, the only file with hand-written PayPal answers, each with the reason, most built on a recorded
object. A test checks every recording for secrets, emails and account ids, and against PayPal's spec snapshot.
`handwritten-payloads.test.ts` fails when a PayPal payload (an order with purchase units, a payment list, a webhook
event, a fee breakdown, a signature answer or a Transaction Search row) is written by hand in any other test file under
`src/` or `integration-tests/`.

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
the sandbox, approves orders as the buyer in a headless browser and rewrites its recording. Ids, people and accounts are
replaced by fixed placeholders and most times are moved to a fixed date, so `git diff` of the recordings afterwards
shows only what PayPal changed; a test that fails then points to a change of PayPal's API. The buyer's login is kept in
`~/.cache/medusa-paypal-recorder/buyer-state.json` (`PAYPAL_BUYER_STATE`); the sandbox locks the buyer's login after too
many attempts ("maximum number of attempts reached"), so each scenario submits the password at most once. Webhook events
come from the app's event list (`GET /v1/notifications/webhooks-events`), events the sandbox cannot cause from PayPal's
simulator. PayPal posts the events the scenarios cause to every webhook URL of the app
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

- Mutated: `src/providers/paypal/**/*.ts`, `src/jobs/reconcile-paypal-payments.ts`,
  `src/workflows/paypal-reconciliation/**/*.ts` and `src/workflows/paypal-notifications/**/*.ts`, without `__tests__`
  and `_testing.ts`.
- Reports: `reports/mutation/mutation.html` and `reports/mutation/mutation.json`.
- There is no threshold: `stryker.config.mjs` sets no `thresholds`, so the run never fails because of its score. Read
  the report.
- It does not run in CI or before a release.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `fix:` or `perf:` makes a patch
release, `feat:` a minor one, `feat!:` or a `BREAKING CHANGE:` footer a major one; `chore:`, `docs:`, `ci:`, `test:` and
`refactor:` release nothing. Every push or merge to `main` runs the release workflow, which publishes the next version
to npm after the owner's approval and creates the GitHub release with notes from these messages.

Before publishing, the release workflow (`.github/workflows/release.yml`) runs `format:check`, `build`, `lint`,
`typecheck`, `test` and the integration tests against `postgres:17`, without Redis, so the Redis case of `webhook-retry`
does not run there. It then packs the package and publishes that file in a separate job in the GitHub environment `npm`.
