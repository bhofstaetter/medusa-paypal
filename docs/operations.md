# Operations

For whoever runs the shop: going live, environments and secrets, routine tasks, updates and shutting PayPal down. For a
specific symptom, see [Troubleshooting](troubleshooting.md).

## Environments

- Each environment gets its own REST app, with its own webhook on its own backend URL.
- Use staging only with a sandbox app. With live credentials, reconciliation of a staging database reads the live
  account: it raises an alert for each live payment the staging database does not know, and on a copy of the production
  database it can void authorizations and record refunds of real payments.

## Switching from sandbox to live

1. Create the live app and enable [Transaction Search](setup.md#transaction-search) in it. Add the webhook with the
   [events](setup.md#webhook) on the production URL. Note the webhook ID.
2. Set `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_WEBHOOK_ID` to the live values and set
   `PAYPAL_ENVIRONMENT=production`. Set the storefront's client ID too. Restart backend and storefront.
3. Work through the [checklist](#checklist-before-the-first-live-purchase).

**What is left from the sandbox.** If the live API answers 404 for sandbox orders, as PayPal does for an order ID it
does not know, the effects are harmless as long as nobody ships sandbox orders:

- Reconciliation logs `[paypal] reconciliation failed for session … 404` on level `warn` for sandbox sessions whenever
  it reads them (hourly while recent or authorized, otherwise weekly) until they leave its windows, after 7, 30 or 180
  days. Log alerting on `error` does not fire.
- Sandbox payments can no longer be captured or refunded. Canceling a sandbox order with an authorized payment cancels
  the order and raises the alert `void-failed`; ignore it.
- Open carts with a sandbox session get a new session when the buyer opens the checkout again. Medusa then deletes the
  old session, and the provider reads its PayPal order only if the session may hold money (it asked PayPal for money, or
  its status is past approval). The live API answers such an order with 404 `INVALID_RESOURCE_ID`; the provider counts
  that as holding no money and deletes the session without an alert. Any other error of PayPal, also a 404 without
  PayPal's issue, keeps the session and fails the cart change.
- Open payment links create a new live PayPal order when paid. Replacing the sandbox session goes the same way.

To avoid these leftovers, go live with a database without sandbox orders: freshly set up and filled only with master
data.

## Secrets, webhook ID and certificates

- **Secret rotated:** enter the new secret and restart. Once PayPal no longer accepts the old secret, PayPal calls fail,
  at the latest when the cached access token expires. The storefront needs only the client ID.
- **New app:** client ID (backend and storefront), secret and webhook ID change together. A new app of the same PayPal
  account reads the orders of the old one (measured in the sandbox: 200).
- **Another PayPal account:** see [Switching to another PayPal account](#switching-to-another-paypal-account).
- **Wrong webhook ID:** see [Webhooks are rejected](troubleshooting.md#webhooks-are-rejected).
- **Certificates:** the plugin checks signatures through PayPal's API. Nothing to do when PayPal changes certificates.
- **New backend URL:** change the webhook URL in PayPal.

## Switching to another PayPal account

The backend holds one PayPal configuration. After the switch, every PayPal call for an old payment uses the new account:
capture, refund and void from the admin, the order read when Medusa deletes a session that may hold money (it asked
PayPal for money or its order is past approval; `mayHoldMoney` in `src/providers/paypal/lib/session-data.ts`), and
reconciliation. What PayPal answers another account for these orders was not measured (the tests have one app of one
sandbox merchant; that answer needs a second sandbox merchant account). The plugin then acts by the answer:

- **404 with the issue `INVALID_RESOURCE_ID` or `RESOURCE_NOT_FOUND`:** the order counts as unknown and holding no
  money. Medusa deletes the session without a void and without an alert (`deletePayment` in
  `src/providers/paypal/lib/service.ts`). A cart change with such a session is allowed (`held-payment-lock.ts`).
- **Any other error:** deleting the session fails and the session stays; the cart change fails.
- Reconciliation logs `[paypal] reconciliation failed for session …` without an alert: on level `warn` for every 404,
  whatever the issue, and on level `error` for any other error (`reconcileSession` in
  `src/workflows/paypal-reconciliation/lib/reconcile.ts`).
- Capture, refund and void of old payments fail with PayPal's error. Transaction Search reads the new account only, so
  nothing reports changes in the old account any more (disputes, refunds there, expiring authorizations).

So money the old account holds is no longer handled from the shop. Before the switch:

1. Capture or void every open authorization; refund what is due.
2. Let open checkouts and payment links be paid first. A session of the old account that is still open after the switch
   goes as described above.
3. Keep access to the old account: disputes and later refunds of old payments are handled there, and Medusa does not
   learn about them.

## Routine tasks

- **Daily:** read the feed (the notifications behind the bell in the admin) and the alert mailbox and handle each case
  as its [alert](alerts.md) says.
- **Daily, in manual-capture mode:** capture authorized payments, at the latest after 3 days.
- **Daily:** search the log for the lines that create no feed entry ([log lines](alerts.md#log-lines)), above all
  `[paypal] Webhook rejected`, `[paypal] ALERT delete`, `[paypal] Cancel refused`, repeated
  `[paypal] reconciliation failed` on level `error`, `[paypal] transaction-search failed` and
  `[paypal] reconciliation skipped`.
- **For disputes:** see [Disputes and reversals](admin.md#disputes-and-reversals).
- **Monthly, accounting:** fees per payment through the admin API. See below.
- **Monitoring (for developers):** `GET /admin/paypal/status` returns the checks of the
  [PayPal status page](admin.md#paypal-status-page) as JSON, for an uptime check
  ([Reference](reference.md#get-adminpaypalstatus)).

### Fees for accounting (for developers)

Query the payments page by page. You need an [admin token](troubleshooting.md#tools-for-developers).

```sh
curl -s -g -H "Authorization: Bearer <admin-token>" \
  "https://<backend>/admin/payments?created_at[\$gte]=2026-11-01&created_at[\$lt]=2026-12-01\
&fields=%2Bdata,%2Bprovider_id&limit=100&offset=0"
```

Evaluate only payments with `provider_id` `pp_paypal_paypal`. Part of `data`, with example values:

```json
{
  "capture_id": "3C679366HH908993F",
  "seller_receivable_breakdown": {
    "gross_amount": { "currency_code": "EUR", "value": "49.90" },
    "paypal_fee": { "currency_code": "EUR", "value": "1.94" },
    "net_amount": { "currency_code": "EUR", "value": "47.96" }
  },
  "seller_payable_breakdowns": {
    "1JU08902781691411": {
      "gross_amount": { "currency_code": "EUR", "value": "12.50" },
      "paypal_fee": { "currency_code": "EUR", "value": "0.24" },
      "net_amount": { "currency_code": "EUR", "value": "12.26" }
    }
  }
}
```

- The values are PayPal amounts as text, taken over unchanged.
- In a foreign currency, `seller_receivable_breakdown` also has `receivable_amount` and `exchange_rate`.
- `seller_payable_breakdowns` has one entry per refund ID, also for refunds recorded from PayPal, if PayPal returned a
  breakdown for it.
- PayPal's own reports remain authoritative, because Medusa does not record disputes and reversals.

## Changing regions, shipping options and variants

The plugin does not guard Medusa's admin configuration. After a capture whose answer was lost, an admin who removes
PayPal from the cart's region (`POST /admin/regions/:id` without `pp_paypal_paypal` in `payment_providers`, the
`update-regions` run route or `DELETE /admin/regions/:id`), deletes the cart's shipping option or deletes a variant in
the cart gets 200 (measured on Medusa 2.24.1 and 2.25.0). The signed capture webhook then answers 200 but places no
order: Medusa's `complete-cart` refuses the cart (for the region: `validateCartPaymentsStep`, core-flows
`cart/steps/validate-cart-payments.js:54`, called at `cart/workflows/complete-cart.js:336`). PayPal keeps the money.

Reconciliation reports it as `capture-without-order` (`classify.ts`) once the capture is older than 1 hour, at its next
hourly run (`schedule: '0 * * * *'`), so after 1 to 2 hours ([alert](alerts.md#alert-kinds)).

- Neither the plugin nor the Medusa admin lists the carts that have a PayPal payment in progress, so no check shows that
  none is open. Make these changes while no checkout is running (the lost-answer case needs a capture that is about to
  complete its cart), and keep the [alert](alerts.md#alert-kinds) in view for the next 2 hours.
- Nothing retries the completion afterwards: reconciliation only voids, records refunds and refunds the payments of
  canceled orders. If PayPal's capture is already in, restore the region's PayPal provider (`pp_paypal_paypal` in
  `payment_providers`), then [resend the webhook](troubleshooting.md#resend-a-webhook) `PAYMENT.CAPTURE.COMPLETED` of
  that capture.
- A deleted shipping option or variant cannot be restored: Medusa's admin API creates a new one with a new ID, which the
  cart does not reference. Refund the payment in PayPal and inform the buyer.

Listed with the other [limits](reference.md#limits).

## Failed webhooks

While the provider is registered, Medusa answers every webhook with 200 and processes it about 5 s later, so PayPal does
not send it again by itself.

- **PayPal's signature check unreachable** (network error, timeout, `5xx`, `429`): the plugin logs
  `[paypal] Webhook processing failed: …; Medusa retries the event on its Redis event bus, …` (warn) and hands the error
  to Medusa. With the [Redis](setup.md#redis) event bus, Medusa runs the event up to 3 times, with the wait of
  `jobOptions.backoff` in between (60 s in the example; without a backoff at once). One run spends at most 60 s on the
  signature check (another 60 s reading the PayPal order of a deleted payment session). Nothing is recorded or alerted
  before the check, so a retry records nothing twice. Without Redis there is no retry; Medusa logs
  `An error occurred while processing payment.webhook_received` (error).
- **Not retried:** a signature PayPal does not confirm (`[paypal] Webhook rejected`), missing signature headers
  (`[paypal] Webhook dropped`), a body that is not JSON, and a check PayPal refuses, for example for wrong credentials
  (`[paypal] Webhook processing failed: …; resend the event in PayPal`). They would fail again.

What to do: for every `[paypal] Webhook processing failed` line, check about 5 minutes later whether the event took
effect ([check](troubleshooting.md#resend-a-webhook), step 4); if not, fix the cause and
[resend it](troubleshooting.md#resend-a-webhook). Reconciliation reports lost payment events after 1 hour at the
earliest, but nothing replaces a lost dispute, reversal or pending event: resend those in any case.

## Reconciliation load

The hourly job reads PayPal in proportion to recent payments and changes, not to all orders stored
([what it reads when](alerts.md#reconciliation)). Per run:

| What                | PayPal calls                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| Transaction Search  | one per 500 transactions, at least one, of the last 7 days and of one older 7.5-day slice                |
| Recent sessions     | one per session created in the last 6 hours                                                              |
| Open authorizations | one per authorized, uncaptured payment up to 30 days old                                                 |
| Changes in Medusa   | one per payment captured, canceled or refunded in Medusa in the last 6 hours                             |
| Canceled orders     | one per PayPal payment session of an order canceled in the last 24 hours                                 |
| Changes at PayPal   | one per session with a transaction Medusa does not show yet, one per authorization of an unknown session |
| Weekly check        | one per session in the old windows created in this hour of the week (1/168)                              |
| Webhook check       | one, once a day at 00:00 UTC                                                                             |

Each session is read once per run, also if several rows name it. A session with a finding is read a second time, plus
the calls of the action taken on it.

Outside the hourly job, each webhook for a change Medusa does not book (for example a refund made in PayPal) reads the
PayPal order of its session once or twice.

Transaction Search pages are read one after another, sessions 2 at a time; the client retries PayPal's `429` and `5xx`
and honors `Retry-After` ([PayPal calls](reference.md#timeouts-and-retries)).

Example: a shop with 50,000 PayPal orders a month (about 70 an hour, 300,000 captured payments in 180 days) needs about
2,730 calls per run. Of these, 49 are pages of Transaction Search (one row per order: 24 pages for the last 7 days, 25
for the daily slice) and 2,678 are order reads (sessions of the last 6 hours, this hour's share of the weekly check and
sessions changed at PayPal). In the sandbox an order read took 0.8 s and a page 1.1 s (median; 1.1 s and 1.7 s for the
slowest tenth of the calls). At 2 order reads in parallel, a run then takes about 19 minutes (26 minutes for the slowest
tenth). With manual capture, the open authorizations add one call per payment not yet captured. A run holds the lock
`paypal-reconciliation` through Medusa's locking module (`execute`) for as long as it runs; a run that starts while it
is held waits at most 1 s and is skipped (`[paypal] reconciliation skipped`). The lock has no time limit of its own: the
Redis provider renews its lease while the run lives, the in-memory provider never expires it, and the Postgres provider
ends it with the database connection of the run, so a crashed process leaves no row behind (the plugin's other locks on
Postgres: [Locking providers](setup.md#locking-providers)). On Postgres, a run that another process holds up is skipped
after about 5 s with the `lock_timeout` that [several processes need](setup.md#postgres-locking-with-several-processes).
Medusa's scheduler starts no such overlapping run: in one process the in-memory workflow engine plans the next run only
after the last one ended, and with several workers the Redis workflow engine starts each hourly run in one of them and
skips it while an earlier one is still going in any process (Medusa 2.24.1 and 2.25.0). This lock refuses a run started
by hand and, with the Postgres locking provider, one of a second backend without the shared Redis. A skipped lock is
logged with its key and reason and does not count the run as failed. Each session is locked on its own
(`paypal-reconciliation:<session id>`), so a run and a webhook never reconcile the same session at once; one of them
skips it. On Postgres every running `execute` holds one connection of the pool (maximum 10) for its whole job. The
plugin therefore runs at most 2 chains of locked jobs per process, whatever starts them (run sessions, webhooks); the
others wait in the process for a turn, and a lock taken inside a job (the refund booking of a session) uses its chain's
turn. With the run's own lock that holds at most 5 connections (measured: with 10 held, a query waited 5005 ms; with the
limit, the run plus 12 webhooks held at most 5). An admin refund takes no turn, so that it answers within its 30 s lock
budget whatever the sessions do; each running admin refund adds about 2 connections (its lock and the queries of
Medusa's refund), and one that waits for a refund of the same payment in the same process adds none. So at most 2 admin
refunds of PayPal payments run at once per process; a third answers 409 `payment_refund_busy` at once. Measured on
Postgres with Medusa 2.24.1: a run over 10 sessions used at most 3 connections, with 2 refunds at most 7; 10 refunds
sent at once during a run used at most 8, none waited for a connection, and a store request answered in 10 ms. Without
the limit the same 10 refunds exhausted the pool: 500 after 60 s, a store request waited 60 s and the run failed.

## Checklist before the first live purchase

- [ ] Live app. `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_WEBHOOK_ID` from this app.
      `PAYPAL_ENVIRONMENT=production`. Client ID also in the storefront.
- [ ] Webhook on `https://<backend>/hooks/payment/paypal_paypal` with the [events](setup.md#webhook).
- [ ] `PAYPAL_AUTO_CAPTURE` chosen on purpose ([capture mode](admin.md#capture-mode)). For manual capture: it is clear
      who captures daily.
- [ ] The webhooks of this PayPal app reach only backends of this database ([webhook](setup.md#webhook)).
- [ ] Transaction Search enabled in the live app. After the first full hour, no line
      `[paypal] ALERT transaction-search-not-permitted`.
- [ ] After the first run at 00:00 UTC, no line `[paypal] ALERT webhook-events-missing`.
- [ ] `PAYPAL_TRANSACTION_SEARCH` removed from the environment; it no longer has an effect.
- [ ] `PAYPAL_RECONCILIATION_AUTO_VOID` empty or missing, not `false` from a test or restore.
- [ ] `STOREFRONT_URL` is the public shop URL. The page `/pay/<id>` exists.
- [ ] `SHOP_ALERT_EMAIL` set, providers for `email` and `feed` registered,
      [test mail](troubleshooting.md#no-alert-mails) received.
- [ ] Redis registered, or exactly one backend process is guaranteed ([Redis](setup.md#redis)). With
      `MEDUSA_WORKER_MODE=server`, at least one worker runs.
- [ ] `pp_paypal_paypal` enabled in the region. Currency in the [list](setup.md#supported-currencies).
- [ ] PayPal account verified. Receiving limits and receiving preferences per currency clarified
      ([account settings](setup.md#paypal-account-settings)).
- [ ] Staff refund in Medusa, not in the PayPal account.
- [ ] Order confirmation with fallback ([order confirmation](setup.md#order-confirmation)).
- [ ] Log alerting on `[paypal]` lines of level `error`, on `[paypal] Alert event failed`,
      `[paypal] Webhook processing failed` and on `An error occurred while processing paypal.alert` (or
      `payment_link.created`).
- [ ] Rate limit at the reverse proxy for `POST` on `/store/carts/*`, `/store/payment-collections/*/payment-sessions`,
      `/store/payment-links/*` and `/hooks/payment/*`. Each of these calls can trigger PayPal calls.
- [ ] The reverse proxy waits long enough for `POST /store/carts/:id/complete` and
      `POST /store/payment-links/:id/complete` ([PayPal calls](reference.md#timeouts-and-retries)).
- [ ] The test purchases from the [quick start](../README.md#quick-start), step 10. Plus a partial refund in the admin
      that arrives in PayPal.

## Update

- This package version requires Medusa 2.24.1 or later (peer dependency `>=2.24.1`) and is tested with 2.24.1 and 2.25.0
  ([compatibility](../README.md#compatibility)). What to do when updating, and the changes per version, are in the
  [release notes](release-notes.md); the commit list is in the
  [GitHub releases](https://github.com/bhofstaetter/medusa-paypal/releases).
- Several protections depend on Medusa internals of the tested versions: the lists of guarded admin and store routes and
  of locked workflow IDs, the hook `completeCartWorkflow.hooks.validate`, the lock keys of cart completion, payment
  processing and payment session creation, the webhook route and how it hands events to the provider, the refund
  workflows and steps, the error handling of payment cancel in Medusa, and the payment module's container. Each
  remaining binding with its guard test is listed in
  [Remaining Medusa internals](reference.md#remaining-medusa-internals).
- Upgrade Medusa only when a package version names the new Medusa version. A new Medusa version can bring admin routes
  or workflows that the plugin's locks do not know, without anything failing.
- After every update of the package or Medusa, test in the sandbox: a purchase, a purchase with a closed tab, a partial
  refund, a payment link, and in manual-capture mode a capture and a cancel.
- The plugin creates no tables of its own and ships no migrations. It keeps two short-lived entries in Medusa's caching
  module (`Modules.CACHING`) for the [PayPal status page](admin.md#paypal-status-page): the last reconciliation run (7
  days) and the page's last result (60 seconds). Without that module the page works, uncached and without the last run
  (`src/workflows/paypal-reconciliation/lib/status.ts`, `cacheOf`).

## Shutting down

**Step 1, no new PayPal payments.** Disable `pp_paypal_paypal` in all regions. Keep plugin and provider registered, so
that capture, refund and cancel of existing payments keep working through Medusa and reconciliation keeps recording.

- Capture or cancel authorized payments.
- [Close](troubleshooting.md#customer-does-not-pay-the-payment-link) unpaid payment links. Disabling the region does not
  close them: Medusa checks the region's providers only for carts, so a link stays payable through PayPal.
- Stay in step 1 as long as refunds are expected, for returns or goodwill.

**Step 2, remove the package.** Remove the entries from `plugins` and from the payment module, uninstall the package and
delete the webhook in PayPal.

- Capture and refund of PayPal payments in Medusa then fail with
  `Unable to retrieve the payment provider with id: pp_paypal_paypal`. Canceling an order with an authorized PayPal
  payment cancels the order, but the authorization stays at PayPal; void it in the PayPal account.
- Reconciliation no longer runs. Nothing reports open authorizations, refunds made in PayPal or disputes any more.
- Refunds are then only possible in the PayPal account, without a record in Medusa.
- Left behind: sessions and payments with `pp_paypal_paypal`, the tokens in
  `payment_collection.metadata.payment_link_token` and the stored notifications. Without the package, no route accepts
  the tokens any more.
