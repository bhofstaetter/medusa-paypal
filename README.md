# @bhofstaetter/medusa-paypal

[![npm version](https://img.shields.io/npm/v/@bhofstaetter/medusa-paypal)](https://www.npmjs.com/package/@bhofstaetter/medusa-paypal)
[![downloads](https://img.shields.io/npm/dm/@bhofstaetter/medusa-paypal)](https://www.npmjs.com/package/@bhofstaetter/medusa-paypal)
[![CI](https://github.com/bhofstaetter/medusa-paypal/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bhofstaetter/medusa-paypal/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@bhofstaetter/medusa-paypal)](LICENSE)
[![node](https://img.shields.io/node/v/@bhofstaetter/medusa-paypal)](https://www.npmjs.com/package/@bhofstaetter/medusa-paypal)
[![Medusa peer range](https://img.shields.io/npm/dependency-version/@bhofstaetter/medusa-paypal/peer/@medusajs/medusa)](https://www.npmjs.com/package/@bhofstaetter/medusa-paypal)

A PayPal plugin for shops on Medusa 2, for the people who run the shop and the developers who connect it. One package
brings the payment provider, admin widgets and a status page, a React component for the storefront, an hourly
reconciliation with PayPal and alerts for what needs a person.

## Features

**Checkout**

- PayPal's buttons in the storefront through the React component `PayPalPayment`.
- Checkout by redirect: the buyer pays on PayPal's page and comes back to your `return_url`, without PayPal's JavaScript
  buttons. The examples have the button and the return page.
- Payment links: if an order edit raises the total, you create a link in the admin to pay the difference with PayPal.
  The plugin mails it to the order's email address if an email provider is set up.
- Capture at checkout (default), or authorize at checkout and capture later in the admin, for example after shipping
  (`PAYPAL_AUTO_CAPTURE=false`).
- English or German: admin widgets, status page, alerts and mails. The component speaks English and brings German texts.

**Admin**

- Capture the full amount. An authorization older than 3 days is re-authorized first.
- Refund, in full or in parts.
- Cancel: an open authorization is voided at PayPal.
- Edit lock: while a PayPal payment is only authorized, order edits, claims, exchanges and returns are refused, so
  Medusa does not void the authorization.
- Widget "PayPal fees" on the order: gross, PayPal fee and net of each capture, and the refunded fee of each refund.
- Payment link widget on the order: open amount, create and copy the link, abandon a payment-link payment that PayPal no
  longer holds.
- Settings → PayPal: credentials, webhook, Transaction Search, last reconciliation and the provider options in effect.

**Safety net**

- Signed webhooks: if the buyer closes the tab after approving, PayPal's webhook still creates the order.
- Every hour, reconciliation compares Medusa with PayPal. It finds money without an order, captures and refunds Medusa
  did not record, and open authorizations.
- Alerts go to the admin feed (the notifications behind the bell); most kinds also by mail if `SHOP_ALERT_EMAIL` is set.
  They cover disputes, reversals, denied, declined and pending captures, and what reconciliation finds. Each alert says
  what to do.
- While a cart is not completed and PayPal holds money for it, the store API refuses changes to the cart. PayPal holds
  money if the first capture of the PayPal order is `PENDING`, `COMPLETED` or `PARTIALLY_REFUNDED`, or, without a
  capture, an authorization is `PENDING`. An open authorization (`CREATED`) lets the change through; if Medusa then
  deletes the payment session, the provider voids the authorization
  ([PayPal holds money](docs/storefront.md#paypal-holds-money)).
- Before checkout completes, the plugin checks amount, currency and shipping address against the state at payment start,
  and the PayPal order's amount, currency and `custom_id` against the payment session.
- Creating, authorizing, capturing and voiding send a `PayPal-Request-Id`, so a network error or a retry does not charge
  the buyer twice. Refunds from the admin form send no idempotency key: a second submit refunds again.

## Why you can trust it with money

**Security**

- A webhook counts only after PayPal confirms its signature. Others are ignored. One whose signature PayPal does not
  confirm logs `[paypal] Webhook rejected`, one without PayPal's signature headers `[paypal] Webhook dropped`
  ([Log lines](docs/alerts.md#log-lines)).
- With a PayPal provider entry in `medusa-config.ts`, the backend does not start if the client ID, the secret or the
  webhook ID is missing or empty, or if a provider option is invalid. The message names the option; for a variable read
  through `flagOf`, such as `PAYPAL_AUTO_CAPTURE`, it names the variable. With the conditional entry of the example, an
  empty `PAYPAL_CLIENT_ID` starts the backend without PayPal ([`medusa-config.ts`](docs/setup.md#medusa-configts)).
- The client secret stays in the backend. The storefront needs only the public client ID, and the status page shows the
  provider options in effect except the secret.
- Report vulnerabilities privately: [Security policy](SECURITY.md).

**Reconciliation**

- It reads PayPal every hour for recent and open payments, and PayPal's Transaction Search for changes of the last 7
  days. Older changes are read once a day, older sessions once a week ([Reconciliation](docs/alerts.md#reconciliation)).
- On its own, it voids a `CREATED` authorization without an order and without a capture that holds money after more than
  1 hour. It voids the open authorization of an order canceled more than 1 hour ago, if PayPal shows exactly one
  authorization, `CREATED`, and no capture, and Medusa has no capture of the payment. It records `COMPLETED` refunds
  made directly in PayPal if the order exists, Medusa shows the payment captured, and the refunds fit the amount Medusa
  has not recorded ([Reconciliation](docs/alerts.md#reconciliation)). `PAYPAL_RECONCILIATION_AUTO_VOID=false` turns the
  voids off.
- Everything else it only reports. It never changes a PayPal payment it cannot match to a payment session of this shop.

**Tests.** Everything here runs from the repository ([Contributing](docs/contributing.md)).

- Unit tests of the backend, the storefront component and the storefront examples: `pnpm run test`. They are more than
  1,500; the command runs three vitest runs and prints a line `Tests <n> passed (<n>)` for each.
- Integration tests run the example backend as a real Medusa app against Postgres, with PayPal's HTTP API stubbed. In CI
  the webhook-retry test also runs on Medusa's Redis event bus.
- Tests read PayPal answers recorded from the PayPal sandbox and check each against PayPal's OpenAPI files. A test fails
  if a line of a test file under `src/` or `integration-tests/` has a key that marks a PayPal payload, such as
  `purchase_units: [{` or `event_type: 'PAYMENT.…'` ([details](docs/contributing.md#recorded-paypal-answers)). Exempt
  are `unrecordable.ts`, the file for states the sandbox cannot produce, `recorded.ts`, `recordings.test.ts` and the
  check itself.
- Mutation tests with Stryker over the provider, reconciliation and notification code are available as
  `pnpm run test:mutation`. They run by hand, not in CI, and have no threshold.
- CI runs format check, build, lint, typecheck and unit tests on Node 22, 24 and 26, plus the integration tests on the
  Node version from `.node-version` (26). Before publishing, the release workflow runs these checks and the integration
  tests again, once, on that Node version (without the Redis case).

**Live runs.** The maintainer also runs real purchases against the PayPal sandbox through a development shop, in a real
browser with real webhook delivery: checkout with the buttons and by redirect, capture and refunds in the admin, refunds
and voids made in PayPal, payment links and a reconciliation run. After each case it compares PayPal's state with
Medusa's database rows. This suite is not in the repository.

## Limits

- **Full capture only,** one capture per authorization. Refunds may be full or partial.
- **Only PayPal's buttons and checkout by redirect**. No card fields, no Apple Pay, no Google Pay, no Fastlane. Card,
  SEPA or Pay Later appear only as buttons PayPal itself offers.
- **No saved payment methods** (vault), **no subscriptions.**
- **Payment links pay with the buttons only,** not by redirect.
- **One PayPal configuration per backend.**
- **No recording of disputes and reversals** in Medusa. The plugin reports them.
- **Currencies:** only those in the [list](docs/setup.md#supported-currencies).

All limits: [Reference](docs/reference.md#limits). Requirements that may surprise:

- The Medusa admin runs on the same origin as the backend (Medusa's default `/app`).
- The admin logs in with a session (Medusa's default, `ADMIN_AUTH_TYPE` unset). With `jwt` the widgets and the status
  page fail with 401 ([Admin API of the plugin](docs/reference.md#admin-api-of-the-plugin)).
- The PayPal REST app needs the feature "Transaction Search" ([Transaction Search](docs/setup.md#transaction-search)).
  Reconciliation needs it to find changes at PayPal without reading every order every hour.
- Redis if you run more than one backend process ([Redis](docs/setup.md#redis)).
- Some safeguards depend on Medusa internals. Read [Update](docs/operations.md#update) before a Medusa upgrade.

## Compatibility

| Package version | Medusa peer range | Tested with           | Node                  |
| --------------- | ----------------- | --------------------- | --------------------- |
| >= 0.4.0        | `>=2.24.1`        | Medusa 2.24.1, 2.25.0 | 22.22.2+, 24.15+, 26+ |
| 0.2.x, 0.3.x    | `^2.23.0`         | Medusa 2.23.2         | 22.22.2+, 24.15+, 26+ |
| 0.1.x           | `^2.23.0`         | Medusa 2.23.2         | 26+                   |

The CI runs the integration tests on the lowest supported Medusa (2.24.1) and on the newest published one (2.25.0 when
this was written) ([Contributing](docs/contributing.md#test-layers)). Medusa 2.24.1 is the lowest because from there on
`createPaymentSessionsWorkflow` locks the cart while it replaces the old payment sessions, and the plugin relies on this
lock for a payment collection with a cart: with 2.23.2 the race test ends with a capture and no order. Versions of
Medusa before 2.24.1 are not supported. 0.3.x and older do not work with 2.24.1 and later: Medusa then waits 5 seconds
for the cart lock that 0.3.x still holds, and every payment session request fails with
`Failed to acquire lock for key "cart_…"` (with the in-memory and Redis locking providers; on Postgres the requests go
through, but 0.3's lock and Medusa's no longer exclude each other). A new project from `create-medusa-app` gets the
newest Medusa. Before you use the plugin with a version other than the tested ones, run the sandbox tests from
[Update](docs/operations.md#update) and read which Medusa internals the plugin depends on
([Remaining Medusa internals](docs/reference.md#remaining-medusa-internals)).

## Requirements

- A PayPal business account with a REST app that has "Transaction Search" enabled.
- A public HTTPS URL of the backend for webhooks. For local work, see [Local development](#local-development).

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

**Storefront.** `PayPalPayment` needs no particular router. On a restart it first calls your `onRestart` so the
storefront reloads its data, for example `router.invalidate()` with TanStack Router. The
[examples](examples/storefront/) are TanStack Start code. To copy them, also install `@medusajs/js-sdk`,
`@medusajs/types` (the SDK's type declarations import it), `@tanstack/react-router`, `@tanstack/react-start`, `react`,
`react-dom` and `zod`. Their texts for buyers are German; replace them, see
[Storefront](docs/storefront.md#checkout-example). The versions the examples are tested with are in
[`examples/storefront/package.json`](examples/storefront/package.json) of the repository (the npm package ships the
examples without it); replace its `workspace:*` with the published version. `@medusajs/types` is not listed there: the
repository installs it at its root, as `2.24.1`. With another React framework, write the server calls yourself from
[Storefront](docs/storefront.md).

## Installation

```sh
# Backend
pnpm add @bhofstaetter/medusa-paypal
# Storefront (only for the PayPalPayment component)
pnpm add @bhofstaetter/medusa-paypal @paypal/react-paypal-js@^11.0.0 react react-dom
```

The commands use pnpm; with npm or yarn, use their own add command. The plugin creates no tables of its own and ships no
migrations, so it needs no database migration.

Peer dependencies and their ranges are in `package.json`. The backend uses all peers except `@paypal/react-paypal-js`,
including `react-i18next` for the widgets. The storefront uses only `react` and `@paypal/react-paypal-js`, which needs
`react-dom` as its own peer. Entry points: [Reference](docs/reference.md#package-entry-points).

**pnpm in a storefront-only project.** By default pnpm installs all peers, including the backend ones. Then `pnpm add`
stops with `ERR_PNPM_IGNORED_BUILDS` (build scripts of `@medusajs/telemetry`, `msgpackr-extract`, `protobufjs` and
others). Turn off automatic peer installation in `pnpm-workspace.yaml`:

```yaml
autoInstallPeers: false
```

pnpm then warns about missing backend peers. This is expected.

**pnpm and build scripts in the backend.** pnpm 12 stops `pnpm install` and `pnpm add` with `ERR_PNPM_IGNORED_BUILDS`
while a dependency's build script is neither allowed nor denied. pnpm still installs the packages. In a Medusa backend
the scripts come from Medusa's own dependencies; the plugin adds none. With Medusa 2.25.0 they were
`@medusajs/telemetry`, `esbuild`, `msgpackr-extract` and `protobufjs`, in the `create-medusa-app` starter also
`@swc/core` and `unrs-resolver`. pnpm 10.11.1 only warned. Decide each with `pnpm approve-builds`, or list them under
`allowBuilds` in `pnpm-workspace.yaml`. The repository's own `pnpm-workspace.yaml` decides these four like this, and its
integration tests run the example backend with it:

```yaml
allowBuilds:
  '@medusajs/telemetry': false
  esbuild: true
  msgpackr-extract: true
  protobufjs: false
```

## Quick start

1. **Install the package** ([Installation](#installation)). In `medusa-config.ts`, add the plugin to `plugins` and the
   provider to the payment module, as in the snippet in [`medusa-config.ts`](docs/setup.md#medusa-configts). Keep your
   own `projectConfig`. For alerts and mails, also register notification providers ([Email](docs/setup.md#email)).
2. **Create a PayPal REST app** in the sandbox and enable "Transaction Search" in its features. Note the client ID and
   secret ([PayPal app](docs/setup.md#paypal-app)).
3. **Add a webhook to the app** with the URL `https://<public backend URL>/hooks/payment/paypal_paypal` and the events
   from [Webhook](docs/setup.md#webhook). `paypal_paypal` follows from the provider entry's `id: 'paypal'`. Note the
   webhook ID. Without a public URL, see [Local development](#local-development).
4. **Fill in the backend `.env`.** At least:

   ```sh
   PAYPAL_CLIENT_ID=<client ID of the REST app>
   PAYPAL_CLIENT_SECRET=<secret of the REST app>
   PAYPAL_WEBHOOK_ID=<ID of the webhook>
   # For the sandbox, leave PAYPAL_ENVIRONMENT out. Never set it empty.
   ```

   - With the conditional entry from [`examples/backend/medusa-config.ts`](examples/backend/medusa-config.ts), the
     backend starts without PayPal if `PAYPAL_CLIENT_ID` is empty. Then `PAYPAL_WEBHOOK_ID` is not required either.
   - Payment links need `STOREFRONT_URL`. Alert mails need `SHOP_ALERT_EMAIL`.
   - Alerts and mails are English by default; `SHOP_NOTIFICATION_LOCALE=de` switches to German
     ([Languages](docs/setup.md#languages)). A payment link mail takes the order's language first if it is German or
     English.
   - Every value takes effect only after a restart. All variables:
     [Environment variables](docs/setup.md#environment-variables).

5. **Start the backend** with `npx medusa develop`. If the start stops, the message names the missing or invalid option,
   or the variable `PAYPAL_AUTO_CAPTURE` if `flagOf` refused it ([Provider options](docs/setup.md#provider-options)). If
   you have no admin user yet, create one with `npx medusa user -e <email> -p <password>`.
6. **In the Medusa admin,** open Settings → Regions, edit the region and enable the payment provider `pp_paypal_paypal`
   (the admin lists it as "Paypal (PAYPAL)"). The region's currency must be in the
   [currency list](docs/setup.md#supported-currencies). Copy a key from Settings → Publishable API Keys for the
   storefront.
7. **Build the storefront side:** fill its `.env` from the [template](docs/setup.md#env-templates), then add checkout
   and payment link page ([Storefront](docs/storefront.md)).
8. **Get a sandbox buyer:** a personal account from the sandbox accounts in the PayPal developer dashboard. Log in with
   it at checkout.
9. **Check the connection:** open Settings → PayPal in the admin. Credentials, Webhook and Transaction Search should
   show OK ([PayPal status page](docs/admin.md#paypal-status-page)). Failed names the reason.
10. **Buy something small.** Then check:

    - The order is in the admin. The widget "PayPal fees" in the order's side column shows gross, fee and net. If the
      widget is missing, check that the plugin is in `plugins` of `medusa-config.ts` and restart `medusa develop`.
    - Buy again and close the tab after approving. The order must appear once PayPal's webhook has arrived (Medusa
      handles it 5 seconds later). A wrong webhook ID shows as the log line `[paypal] Webhook rejected`.
    - After the next full hour, the feed has no alert about the test purchases, and the log no line
      `[paypal] ALERT transaction-search-not-permitted`.
    - Alert mails: [No alert mails](docs/troubleshooting.md#no-alert-mails).

### Local development

Webhooks need a public URL. You have two options:

- **Tunnel** (ngrok or similar) to the backend's port: 9000 unless you start `medusa develop` with `-p` or set `PORT`.
  Use `https://<tunnel URL>/hooks/payment/paypal_paypal` as the URL of the sandbox webhook and the real webhook ID.
  Everything works as in production. When the tunnel URL changes, change the webhook's URL at PayPal; if you create a
  new webhook instead, put its ID into `PAYPAL_WEBHOOK_ID` and restart.
- **Placeholder ID:** skip step 3 and set `PAYPAL_WEBHOOK_ID` to a placeholder of letters and digits only, such as
  `placeholder`; it lets the backend start. The signature check then rejects every webhook, and the status page shows
  Webhook as Failed.
  - Works: purchase with the tab open, capture and refund in the admin, payment links, reconciliation and its alerts.
  - Does not work: order after a closed tab, recording `PENDING` payments, all webhook alerts, the immediate
    reconciliation after a refund or void made in PayPal (PayPal lists them in Transaction Search up to 3 hours late).
    The daily webhook check logs `[paypal] webhook check failed` at 00:00 UTC.

Medusa's `notification-local` with `channels: ['feed', 'email']` writes mails to the log ([Email](docs/setup.md#email)).

## Documentation

**For operators** (run the shop, configure, react to alerts)

| I want to …                                                      | File                                        |
| ---------------------------------------------------------------- | ------------------------------------------- |
| create the PayPal app, the webhook and enable Transaction Search | [Setup: At PayPal](docs/setup.md#at-paypal) |
| capture, refund, cancel, create payment links, look up terms     | [Admin](docs/admin.md)                      |
| understand an alert or a log line                                | [Alerts](docs/alerts.md)                    |
| fix a problem: money without order, no mails, outage, restore    | [Troubleshooting](docs/troubleshooting.md)  |
| go live, run routine tasks, update, shut down                    | [Operations](docs/operations.md)            |
| see what changed and what to do when updating                    | [Release notes](docs/release-notes.md)      |

**For developers** (integrate the storefront, extend, work on the plugin)

| I want to …                                                        | File                                                  |
| ------------------------------------------------------------------ | ----------------------------------------------------- |
| configure the backend: `medusa-config.ts`, options, email, Redis   | [Setup: In the backend](docs/setup.md#in-the-backend) |
| build the checkout and the payment link page                       | [Storefront](docs/storefront.md)                      |
| copy working code: `medusa-config.ts`, checkout, payment link page | [Examples](examples/)                                 |
| look up exports, admin API, events, payment data, error messages   | [Reference](docs/reference.md)                        |
| see every limit                                                    | [Limits](docs/reference.md#limits)                    |
| work on the plugin itself: checks, tests, releases                 | [Contributing](docs/contributing.md)                  |
| see what changed and what to do when updating                      | [Release notes](docs/release-notes.md)                |

## Contributing

Checks, test layers, recorded PayPal answers, mutation tests and releases: [Contributing](docs/contributing.md).

## Security

Found a vulnerability? Please report it privately, not as a public issue: [Security policy](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE). The PayPal OpenAPI files in
[`src/providers/paypal/__tests__/spec/`](src/providers/paypal/__tests__/spec/) come from PayPal and are licensed under
Apache-2.0 ([LICENSE](src/providers/paypal/__tests__/spec/LICENSE)). They are not part of the npm package.
