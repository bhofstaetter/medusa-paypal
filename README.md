# @bhofstaetter/medusa-paypal

A PayPal plugin for Medusa 2. Buyers pay with the PayPal buttons or by redirect to PayPal. You capture at checkout or
later in the admin, for example after shipping (`PAYPAL_AUTO_CAPTURE=false`). Alerts and mails come in English or
German.

## Why this plugin

- Every hour, reconciliation compares Medusa with PayPal and finds money without an order and unrecorded captures or
  refunds.
- Alerts go to the admin feed (the notifications behind the bell) and, for most kinds, by mail, also for disputes,
  reversals and declined captures. Each alert says what to do.
- While PayPal holds money for a cart, the store API refuses changes to the cart. Before checkout completes, the plugin
  checks amount, currency and shipping address.
- If the buyer closes the tab after approving, the signed PayPal webhook still creates the order.
- A network error or a retry does not charge the buyer twice.

The plugin captures only the full amount.

## Compatibility

| Package version | Medusa peer range | Tested with   | Node                  |
| --------------- | ----------------- | ------------- | --------------------- |
| >= 0.2.0        | `^2.23.0`         | Medusa 2.23.2 | 22.22.2+, 24.15+, 26+ |
| 0.1.x           | `^2.23.0`         | Medusa 2.23.2 | 26+                   |

Some safeguards depend on Medusa internals. Read [Update](docs/operations.md#update) before a Medusa upgrade.

## Requirements

- The Medusa admin runs on the same origin as the backend (Medusa's default `/app`).
- A PayPal business account with a REST app that has the feature "Transaction Search" enabled
  ([Transaction Search](docs/setup.md#transaction-search)). Reconciliation needs it to find changes at PayPal without
  reading every order every hour.
- A public HTTPS URL of the backend for webhooks. For local work, see [Local development](#local-development).
- Redis if you run more than one backend process ([Redis](docs/setup.md#redis)).

The plugin needs these parts but does not bring them:

| You provide                                | Used for                                      | Example or details                                              |
| ------------------------------------------ | --------------------------------------------- | --------------------------------------------------------------- |
| Notification providers for feed, email     | Alerts, alert mails, payment link mails       | [Email](docs/setup.md#email)                                    |
| Order confirmation                         | Mail to the customer after buying             | [Order confirmation](docs/setup.md#order-confirmation)          |
| Storefront checkout page                   | Payment session, buttons, completing the cart | [Checkout](docs/storefront.md#checkout)                         |
| Storefront page of `return_url` (optional) | Return from PayPal in checkout by redirect    | [Checkout by redirect](docs/storefront.md#checkout-by-redirect) |
| Storefront page `/pay/<id>`                | Paying a payment link                         | [Payment link page](docs/storefront.md#payment-link-page)       |

- Without a feed provider, only the feed entry fails. The alert mail still goes out.
- Without an email provider, the mail fails with a [log line](docs/alerts.md#log-lines).

### Storefront

- `PayPalPayment` needs no particular router. On a restart it first calls your `onRestart` so the storefront reloads its
  data, for example `router.invalidate()` with TanStack Router.
- The [examples](examples/storefront/) are TanStack Start code. To copy them, also install `@medusajs/js-sdk`,
  `@tanstack/react-router`, `@tanstack/react-start`, `react-dom` and `zod`. `examples/storefront/package.json` has the
  tested versions; replace its `workspace:*` with the published version.
- With another React framework, write the server calls yourself from [Storefront](docs/storefront.md).

## Installation

```sh
# Backend
pnpm add @bhofstaetter/medusa-paypal
# Storefront (only for the PayPalPayment component)
pnpm add @bhofstaetter/medusa-paypal @paypal/react-paypal-js
```

Peer dependencies and their ranges are in `package.json`. The backend uses all peers except `@paypal/react-paypal-js`,
including `react-i18next` for the widgets. The storefront uses only `react` and `@paypal/react-paypal-js`.

**pnpm in a storefront-only project.** By default pnpm installs all peers, including the backend ones. Then `pnpm add`
stops with `ERR_PNPM_IGNORED_BUILDS` (build scripts of `@medusajs/telemetry`, `msgpackr-extract`, `protobufjs` and
others). Turn off automatic peer installation in `pnpm-workspace.yaml`:

```yaml
autoInstallPeers: false
```

pnpm then warns about missing backend peers. This is expected.

| Entry point                                    | Side       | Content                                                              |
| ---------------------------------------------- | ---------- | -------------------------------------------------------------------- |
| `@bhofstaetter/medusa-paypal`                  | Backend    | Plugin name for `plugins[].resolve`; not importable                  |
| `@bhofstaetter/medusa-paypal/providers/paypal` | Backend    | Payment provider                                                     |
| `@bhofstaetter/medusa-paypal/env-flag`         | Backend    | `flagOf`: reads an env flag as boolean, e.g. for `auto_capture`      |
| `@bhofstaetter/medusa-paypal/paypal-checkout`  | Backend    | `PAYPAL_PROVIDER_ID` (`pp_paypal_paypal`) and helpers                |
| `@bhofstaetter/medusa-paypal/storefront`       | Storefront | Component `PayPalPayment`, German texts `PAYPAL_PAYMENT_MESSAGES_DE` |

## Quick start

1. **Install the package** ([Installation](#installation)). In `medusa-config.ts`, add the plugin to `plugins` and the
   provider to the payment module. Keep your own `projectConfig` ([`medusa-config.ts`](docs/setup.md#medusa-configts)).
2. **Create a PayPal REST app** in the sandbox and enable "Transaction Search" in its features. Note the client ID and
   secret ([PayPal app](docs/setup.md#paypal-app)).
3. **Add a webhook to the app** with the URL `https://<public backend URL>/hooks/payment/paypal_paypal` and the events
   from [Webhook](docs/setup.md#webhook). Note the webhook ID. Without a public URL, see
   [Local development](#local-development).
4. **Fill in the backend `.env`** (see [Configuration](#configuration)).
5. **Start the backend** with `npx medusa develop`. If the start stops, the message names the missing or invalid option
   ([Provider options](docs/setup.md#provider-options)). If you have no admin user yet, create one with
   `npx medusa user -e <email> -p <password>`.
6. **In the Medusa admin,** open Settings → Regions, edit the region and enable the payment provider `pp_paypal_paypal`
   (the admin lists it as "Paypal (PAYPAL)"). The region's currency must be in the
   [currency list](docs/setup.md#supported-currencies). Copy a key from Settings → Publishable API Keys for the
   storefront.
7. **Build the storefront side:** fill its `.env` from the [template](docs/setup.md#env-templates), then add checkout
   and payment link page ([Storefront](docs/storefront.md)).
8. **Get a sandbox buyer:** a personal account from the sandbox accounts in the PayPal developer dashboard. Log in with
   it at checkout.
9. **Buy something small.** Then check:
   - The order is in the admin. The widget "PayPal fees" in the order's side column shows gross, fee and net. If the
     widget is missing, check that the plugin is in `plugins` of `medusa-config.ts` and restart `medusa develop`.
   - Buy again and close the tab after approving. The order must appear once PayPal's webhook has arrived (Medusa
     handles it 5 seconds later). A wrong webhook ID shows as the log line `[paypal] Webhook rejected`.
   - After the next full hour, the feed has no alert about the test purchases, and the log no line
     `[paypal] ALERT transaction-search-not-permitted`.
   - Alert mails: [No alert mails](docs/troubleshooting.md#no-alert-mails).

### Local development

Webhooks need a public URL. You have two options:

- **Tunnel** (ngrok or similar): point the sandbox webhook at the tunnel URL and use the real webhook ID. Everything
  works as in production.
- **Placeholder ID:** any non-empty `PAYPAL_WEBHOOK_ID` lets the backend start. The signature check then rejects every
  webhook.
  - Works: purchase with the tab open, capture and refund in the admin, payment links, reconciliation and its alerts.
  - Does not work: order after a closed tab, recording `PENDING` payments, all webhook alerts, the immediate
    reconciliation after a refund or void made in PayPal (PayPal lists them in Transaction Search up to 3 hours late).
    The daily webhook check logs `[paypal] webhook check failed` at 00:00 UTC.

Medusa's `notification-local` with `channels: ['feed', 'email']` writes mails to the log ([Email](docs/setup.md#email)).

To work on the plugin itself, use the Node version from `.node-version` (CI also runs 22 and 24) and the pnpm version
from `packageManager`, then run `pnpm install` and `pnpm run check` (format, build, lint, typecheck, tests). No database
or Docker is needed.

`pnpm run test:integration` builds the plugin and runs checkout, webhook, payment link and reconciliation flows
(`integration-tests/`) against a real Medusa app, the example backend, with only PayPal's HTTP API stubbed. It needs a
Postgres server; the runner creates and drops its own databases. Connection settings come from `DB_HOST`, `DB_PORT`,
`DB_USERNAME` and `DB_PASSWORD` (defaults `localhost`, `5432`, `postgres`, no password), for example:

```bash
docker run -d --name medusa-paypal-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:17
DB_PASSWORD=postgres pnpm run test:integration
```

With `REDIS_URL` set, the example backend runs Medusa's Redis event bus, workflow engine and locking, as several backend
processes would.

#### Recorded PayPal answers

Tests read PayPal answers recorded from the PayPal sandbox in `src/providers/paypal/__tests__/recordings/*.json` through
`recorded.ts` (by recording and step, or by state such as `recordedCapture('PARTIALLY_REFUNDED')`). States the sandbox
cannot produce for an order of ours (a `PENDING` capture, a chargeback row, a valid webhook signature) live in
`unrecordable.ts`, the only file with hand-written PayPal answers, each with the reason, most built on a recorded
object. A test checks every recording for secrets, emails and account ids, and against PayPal's spec snapshot.
`handwritten-payloads.test.ts` fails when a PayPal payload (an order with purchase units, a payment list, a webhook
event, a fee breakdown, a signature answer or a Transaction Search row) is written by hand in any other test file under
`src/` or `integration-tests/`.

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

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `fix:` or `perf:` makes a patch
release, `feat:` a minor one, `feat!:` or a `BREAKING CHANGE:` footer a major one; `chore:`, `docs:`, `ci:`, `test:` and
`refactor:` release nothing. Every push or merge to `main` runs the release workflow, which publishes the next version
to npm after the owner's approval and creates the GitHub release with notes from these messages.

## Configuration

The only full reference is [docs/setup.md](docs/setup.md#environment-variables). The backend needs at least:

```sh
PAYPAL_CLIENT_ID=<client ID of the REST app>
PAYPAL_CLIENT_SECRET=<secret of the REST app>
PAYPAL_WEBHOOK_ID=<ID of the webhook>
# For the sandbox, leave PAYPAL_ENVIRONMENT out. Never set it empty.
```

- `PAYPAL_WEBHOOK_ID` is required only when PayPal is configured. With the conditional entry from
  [`examples/backend/medusa-config.ts`](examples/backend/medusa-config.ts), the backend starts without PayPal if
  `PAYPAL_CLIENT_ID` is empty.
- Payment links need `STOREFRONT_URL`. Alert mails need `SHOP_ALERT_EMAIL`.
- Alerts and mails are English by default; `SHOP_NOTIFICATION_LOCALE=de` switches to German
  ([Languages](docs/setup.md#languages)). A payment link mail takes the order's language first if it is German or
  English.
- Every value takes effect only after a restart.

## Documentation

| I want to …                                                        | File                                       |
| ------------------------------------------------------------------ | ------------------------------------------ |
| connect the backend, configure, set up email and Redis             | [Setup](docs/setup.md)                     |
| build the checkout and the payment link page                       | [Storefront](docs/storefront.md)           |
| capture, refund, cancel, create payment links, look up terms       | [Admin](docs/admin.md)                     |
| understand an alert or a log line                                  | [Alerts](docs/alerts.md)                   |
| fix a problem: money without order, no mails, outage, restore      | [Troubleshooting](docs/troubleshooting.md) |
| go live, run routine tasks, update, shut down                      | [Operations](docs/operations.md)           |
| see what changed and what to do when updating                      | [Release notes](docs/release-notes.md)     |
| copy working code: `medusa-config.ts`, checkout, payment link page | [Examples](examples/)                      |

## Security

Found a vulnerability? Please report it privately, not as a public issue: [Security policy](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE). The PayPal OpenAPI files in
[`src/providers/paypal/__tests__/spec/`](src/providers/paypal/__tests__/spec/) come from PayPal and are licensed under
Apache-2.0 ([LICENSE](src/providers/paypal/__tests__/spec/LICENSE)). They are not part of the npm package.
