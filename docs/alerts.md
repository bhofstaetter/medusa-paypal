# Alerts

For shop staff who receive PayPal alerts, and for developers who watch the logs.

Each alert you get in the feed (the notifications behind the bell in the admin) or by mail contains the steps itself,
after "What to do:". You do not need to open any file. Events with the default text only say to check the details in the
PayPal dashboard. To read the wording in advance, see `src/workflows/paypal-notifications/lib/messages/en.ts` and
`de.ts` of the package; this page does not repeat it.

## How alerts arrive

Every alert appears in the admin feed. Kinds with the channel "feed + mail" also go to `SHOP_ALERT_EMAIL`, if it is set.
The language follows `SHOP_NOTIFICATION_LOCALE` ([Languages](setup.md#languages)).

- **Each case reports once:** one feed entry and one mail per kind and reference, even if the case stays open for weeks.
  `refund-missing-at-paypal`, `canceled-order-not-refunded`, `refund-not-recorded` and `capture-after-cancel` show the
  open amount; a new open amount brings a new alert.
- **Check the feed daily.** It does not remind you. `refund-not-recorded` needs action but comes only in the feed.
- **Track open cases yourself,** for example as tickets. The plugin keeps no "done" state. The open reconciliation cases
  are the lines `[paypal] ALERT reconciliation`, `[paypal] ALERT transaction-search` and
  `[paypal] Payment <id> is still not captured` of the last week: a case of an older payment repeats every hour only
  while its session is read every hour ([Reconciliation](#reconciliation)), otherwise once a week.
- **A failed mail comes back only with the same alert.** Medusa sends a notification again only if the earlier one with
  the same key failed. Reconciliation alerts come again the next time the session is read while the case is open, at the
  latest a week later. Webhook alerts come again only if you [resend the webhook](troubleshooting.md#resend-a-webhook).
  The feed entry does not depend on the mail.

## Reconciliation

The job `reconcile-paypal-payments` compares Medusa with PayPal at every full hour. It runs only if the PayPal provider
is registered in `medusa-config.ts`. You cannot start it by hand. It writes no "run finished" line, so a quiet log does
not prove that it runs.

Each run reads the PayPal order of these payment sessions, 8 at a time:

- **Every hour:** sessions created in the last 6 hours; sessions with an authorized payment, neither captured nor
  canceled, up to 30 days old; sessions of orders canceled in the last 24 hours; sessions with a transaction in the last
  24 hours of PayPal's [Transaction Search](#transaction-search) that Medusa does not show yet.
- **Once a week:** every session in the old windows, counted from the session's creation: without payment and order up
  to 7 days, with payment or order up to 30 days, with a captured payment or a payment canceled in the last 30 days up
  to 180 days.

The weekly check takes the sessions created in the current hour of the week, so it spreads evenly over the week.

**What is found when.** A change at PayPal to an older payment (a refund, void or capture made in PayPal, a capture that
completes or fails after `PENDING`) shows up in Transaction Search within about 3 hours, and reconciliation reads that
payment at the next run. So refunds made in PayPal are recorded within a few hours, also for payments older than 180
days. A canceled order is checked hourly for 24 hours. Everything else about payments older than 6 hours, for example a
reversal PayPal lists without the session ID, is found by the weekly check. Without Transaction Search permission, only
the first three rows and the weekly check remain.

**Load.** The number of PayPal calls depends on what changed, not on how many orders exist. A shop with 50,000 PayPal
orders a month (about 70 an hour, 300,000 captured payments in 180 days) needs per run about 4 pages of Transaction
Search and 2,700 order reads (sessions of the last 6 hours, open authorizations and this hour's share of the weekly
check), at 8 in parallel and about 0.3 seconds per call about 2 minutes. Runs never overlap: while one is still going,
the next logs `[paypal] reconciliation skipped: the previous run is still going` on level `warn` and does nothing.

- Findings without an order, `payment-not-recorded` and `capture-without-order-transaction` wait more than 1 hour, so
  that webhooks can arrive first.
- `authorization-uncaptured` comes more than 2 days after the authorization.
- `authorization-expiring` comes in the last 24 hours before PayPal's `expiration_time`, or before day 29 after the
  authorization if PayPal sends none.
- An error in one session or one page of Transaction Search does not stop the others. Missed runs are not repeated;
  Transaction Search looks back 24 hours, so changes at PayPal during an outage of up to about 20 hours are still found.
  After a longer outage, the weekly check finds them.

What reconciliation does by itself:

- Voids an authorization without an order after more than 1 hour, and reports `authorization-without-order`.
- Voids the open authorization of an order canceled more than 1 hour ago, if PayPal shows exactly one authorization,
  `CREATED`, and no capture. Otherwise it reports `canceled-order-authorization-open`.
- Records refunds made directly in PayPal ([conditions](admin.md#refund)).

With `PAYPAL_RECONCILIATION_AUTO_VOID=false`, reconciliation and Transaction Search void nothing. They report
`authorization-void-disabled` or `canceled-order-authorization-open` instead. Refunds are still recorded. Voids outside
reconciliation still happen, for example when staff cancel an order.

### Transaction Search

Transaction Search is required ([setup](setup.md#transaction-search)). Each run reads the transactions PayPal lists for
the last 24 hours, every page. PayPal lists a transaction up to about 3 hours late, and lists every state of it at the
time it changed (for example an authorization again when it is voided). Reconciliation looks at the newest state of each
transaction that carries a session ID in `custom_field`; for a refund made by Medusa that failed at PayPal, it reads the
capture to find the session.

- Session known, and Medusa already shows the transaction (for example a capture on a captured payment of an open order,
  a refund recorded in Medusa, a void of a canceled payment, a currency conversion): nothing to do.
- Session known, anything else: the PayPal order of the session is read like every other one above.
- An authorization older than 1 hour, still `CREATED`, whose session the database does not know: voided, alert
  `authorization-without-session`.
- A capture whose session the database does not know: `capture-without-order`, or `payment-pending-without-order` while
  PayPal reviews it. The log line repeats on every run while the transaction is in the 24-hour window.

**It requires exactly one Medusa instance per PayPal account** for the last two points: they void every authorization
with a session ID that this database does not know, including those of a second shop or a staging instance on the same
account. With `PAYPAL_TRANSACTION_SEARCH=false`, reconciliation ignores transactions of unknown sessions.

If PayPal refuses Transaction Search to the app, every run logs `[paypal] ALERT transaction-search-not-permitted …` and
raises the alert `transaction-search-not-permitted` once a day.

## Alert kinds

The grouping follows what each alert says; the plugin sets no deadlines. A `…-payment-link` variant belongs to a payment
link. For those, **never cancel the order**: canceling also refunds the paid main payment.

Webhook events without a text of their own get a default text, in the feed only: `PAYMENT.REFUND.PENDING`,
`RISK.DISPUTE.CREATED` and every `CUSTOMER.DISPUTE.*` other than `CREATED`.

### Act now

A buyer was charged and Medusa does not show it correctly, or money flows back.

| Kind                                  | Source                             | Channel     | Meaning                                  |
| ------------------------------------- | ---------------------------------- | ----------- | ---------------------------------------- |
| `capture-without-order`               | reconciliation, Transaction Search | feed + mail | Money captured, no order                 |
| `capture-after-cancel`                | reconciliation                     | feed + mail | Money captured for a canceled payment    |
| `canceled-order-not-refunded`         | reconciliation                     | feed + mail | Order canceled, capture not refunded     |
| `refund-missing-at-paypal`            | reconciliation                     | feed + mail | Refund in Medusa, missing at PayPal      |
| `authorization-expiring`              | reconciliation                     | feed + mail | Authorization expires within 24 hours    |
| `authorization-expiring-payment-link` | reconciliation                     | feed + mail | The same, for a payment link             |
| `receiving-limit-exceeded`            | provider                           | feed + mail | PayPal account at its receiving limit    |
| `money-for-deleted-session`           | webhook                            | feed + mail | PayPal holds money for a deleted session |
| `PAYMENT.CAPTURE.REVERSED`            | webhook                            | feed + mail | Chargeback                               |
| `PAYMENT.REFUND.FAILED`               | webhook                            | feed + mail | Refund failed at PayPal                  |
| `CUSTOMER.DISPUTE.CREATED`            | webhook                            | feed + mail | Buyer opened a dispute                   |

Further help:

- `capture-without-order`, `money-for-deleted-session`:
  [Money taken, but no order](troubleshooting.md#money-taken-but-no-order),
  [Resend a webhook](troubleshooting.md#resend-a-webhook).
- `capture-after-cancel`, `canceled-order-not-refunded`: [Beyond the alert text](#beyond-the-alert-text).
- `PAYMENT.CAPTURE.REVERSED`, `CUSTOMER.DISPUTE.CREATED`: [Disputes and reversals](admin.md#disputes-and-reversals).

### Before shipping

Do not ship, or the order is not recorded as paid.

| Kind                                        | Source         | Channel     | Meaning                                  |
| ------------------------------------------- | -------------- | ----------- | ---------------------------------------- |
| `payment-not-recorded`                      | reconciliation | feed + mail | Order exists, Medusa has no payment      |
| `capture-without-order-transaction`         | reconciliation | feed + mail | Capture on the payment, not on the order |
| `capture-missing-at-paypal`                 | reconciliation | feed + mail | Capture in Medusa, missing at PayPal     |
| `authorization-lost-at-paypal`              | reconciliation | feed + mail | Authorization voided or denied at PayPal |
| `authorization-lost-at-paypal-payment-link` | reconciliation | feed + mail | The same, for a payment link             |
| `PAYMENT.CAPTURE.DECLINED`                  | webhook        | feed + mail | Capture declined                         |
| `PAYMENT.CAPTURE.DENIED`                    | webhook        | feed + mail | Capture denied                           |

### Before the authorization expires

| Kind                                    | Source         | Channel     | Meaning                      |
| --------------------------------------- | -------------- | ----------- | ---------------------------- |
| `authorization-uncaptured`              | reconciliation | feed + mail | Not captured for over 2 days |
| `authorization-uncaptured-payment-link` | reconciliation | feed + mail | The same, for a payment link |

### Soon

Needs clarification; no money is moving.

| Kind                                | Source                             | Channel     | Meaning                                    |
| ----------------------------------- | ---------------------------------- | ----------- | ------------------------------------------ |
| `payment-pending-without-order`     | reconciliation, Transaction Search | feed + mail | PayPal reviews the payment, no order       |
| `capture-not-recorded`              | reconciliation                     | feed + mail | Captured at PayPal, not in Medusa          |
| `canceled-order-authorization-open` | reconciliation                     | feed + mail | Order canceled, authorization open         |
| `refund-not-recorded`               | reconciliation                     | feed        | PayPal refund not recorded in Medusa       |
| `authorization-void-disabled`       | reconciliation, Transaction Search | feed + mail | Orphaned authorization kept, not voided    |
| `authorization-without-order`       | reconciliation                     | feed + mail | No order; authorization voided             |
| `void-failed`                       | provider                           | feed + mail | PayPal did not confirm a void              |
| `transaction-search-not-permitted`  | reconciliation                     | feed + mail | PayPal app lacks Transaction Search, daily |
| `PAYMENT.CAPTURE.PENDING`           | webhook                            | feed        | PayPal reviews a capture                   |

### No action

| Kind                            | Source             | Channel     | Meaning                                   |
| ------------------------------- | ------------------ | ----------- | ----------------------------------------- |
| `authorization-without-session` | Transaction Search | feed + mail | Authorization without session, voided     |
| `payment-link-declined`         | payment link       | feed + mail | Payment-link payment declined             |
| `approval-for-deleted-session`  | webhook            | feed        | Approval for a deleted session, no charge |

## Beyond the alert text

**`capture-after-cancel`.** The admin cannot refund a canceled payment; refund in PayPal. Afterwards reconciliation
reports `refund-not-recorded` once, and logs `[paypal] ALERT reconciliation refund-not-recorded` every hour for about a
day, then once a week until 30 days after the cancel. This is expected; ignore it.

**`canceled-order-not-refunded`.** You can also refund in the admin, on the payment. The refund route works on canceled
orders.

**Expired authorizations** are not reported as `authorization-lost-at-paypal`. That kind needs PayPal to show the
authorization as voided or denied, or the PayPal order as voided. After the expiry, the log lines of
`authorization-uncaptured` and `authorization-expiring` repeat every hour until the session is 30 days old, without a
new feed entry. Capture then fails ([Capture](admin.md#capture)).

**`PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.DENIED`.** An order exists if the capture ran after the purchase: in
manual-capture mode, or after a `PENDING` capture.

**Disputes and reversals:** [Disputes and reversals](admin.md#disputes-and-reversals).

**`void-failed` without an order.** After aborted cart completion, reconciliation voids the authorization after more
than 1 hour and reports `authorization-without-order`. If that void fails too, no new feed entry or mail comes, only
`[paypal] reconciliation failed for session …` on every run. Then void it in PayPal.

**`refund-not-recorded`:** details in
[Record a refund by hand](troubleshooting.md#record-a-refund-by-hand-for-developers).

## Log lines

**Alert on level `error`.** Lines on level `warn` are hints. `authorization-without-order`,
`authorization-without-session` and `payment-link-declined` write no `error` line.

Alerts that also appear in the log:

- `[paypal] ALERT reconciliation <kind> {…}` (error): on every run while open.
- `[paypal] ALERT transaction-search <kind> {…}` (error): on every run.
- `[paypal] ALERT webhook {…}` (error): on every delivery.
- `[paypal] ALERT void-failed {…}` and `[paypal] ALERT deleted-session {…}` (error).
- `[paypal] Payment <id> is still not captured; …` (warn): `authorization-uncaptured`, on every run.
- `[paypal] Payment <id> is still not captured and its authorization expires within a day; …` (warn):
  `authorization-expiring`, on every run.

Only in the log, with no feed entry:

- `[paypal] ALERT delete {…}` (error): Medusa wanted to delete a payment session while PayPal holds money, and the
  plugin refused; or reading the order or the void failed during deletion. Check the payment in PayPal.
- `[paypal] Cancel refused for session …` (error): PayPal has a capture. Check whether Medusa refunded.
- `[paypal] reconciliation failed for session …` (error): every time the session is read. With `404` (warn), PayPal does
  not know the order, for example a sandbox session after switching to live. Harmless.
- `[paypal] reconciliation could not void the authorization …` (error): `canceled-order-authorization-open` follows.
- `[paypal] reconciliation could not record PayPal refund …` (warn): `refund-not-recorded` follows.
- `[paypal] transaction-search failed …` (error): for a page, a capture or a transaction; the next runs try again while
  it is in the 24-hour window.
- `[paypal] ALERT transaction-search-not-permitted: …` (error): the PayPal app lacks Transaction Search, on every run
  ([setup](setup.md#transaction-search)).
- `[paypal] reconciliation skipped: the previous run is still going …` (warn): a run took more than an hour, or a
  crashed run still holds its lock (it expires after an hour).
- `[paypal] Webhook rejected: PayPal did not confirm the signature; …` (error):
  [Webhooks are rejected](troubleshooting.md#webhooks-are-rejected).
- `[paypal] Webhook processing failed: …` (warn): webhook not processed, for example during a PayPal outage. The line
  names the event; [resend it](troubleshooting.md#resend-a-webhook).
- `[paypal] Webhook dropped: no PayPal signature headers; …` (warn): scanners send these too. If the line names a PayPal
  event type, a reverse proxy strips the `paypal-*` headers.
- `[paypal] Alert event failed: …` (warn) and `[paypal] could not emit alert …` (error): no feed entry, no mail.
- `[shop] SHOP_ALERT_EMAIL is not set, …` (warn): a mail alert went only to the feed.
- `[shop] SHOP_NOTIFICATION_LOCALE "<tag>" is not supported (de, en), …` (warn): [Languages](setup.md#languages).
- `An error occurred while processing paypal.alert:` (warn with Redis, error without): Medusa failed to write the feed
  entry or send the mail; the next line names the reason. With Redis,
  `One or more subscribers of paypal.alert failed. Retrying is not configured. …` follows. The same with
  `payment_link.created` concerns the payment link mail.

## When nothing is reported

- A webhook without signature headers logs only `Webhook dropped`, one with headers but without PayPal's confirmation
  only `Webhook rejected`. PayPal still counts the delivery as successful, because Medusa answers 200 before the check.
- A lost alert webhook, after a restart without Redis or for an event you did not subscribe to: no reconciliation
  catches up disputes and reversals.
- Refunds made in PayPal on payment sessions older than 180 days, if reconciliation missed them in Transaction Search
  for 24 hours, are neither recorded nor reported ([Refund](admin.md#refund)).
- Changes at PayPal that Transaction Search lists without the session ID, on payments older than 6 hours, wait for the
  weekly check; on payment sessions older than 180 days they are not reported.
- An ordinary decline at checkout, a refused refund or a failed capture in the admin shows only an error message.
