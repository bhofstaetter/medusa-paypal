# Alerts

For shop staff who receive PayPal alerts, and for developers who watch the logs.

Each alert you get in the feed (the notifications behind the bell in the admin) or by mail contains the steps itself,
after "What to do:" ("Was tun:" in German). You do not need to open any file. Events with the default text only say to
check the details in the PayPal dashboard. To read the wording in advance, see
`src/workflows/paypal-notifications/lib/messages/en.ts` and `de.ts` in the repository (compiled under
`.medusa/server/src/` in the package); this page does not repeat it.

## How alerts arrive

Every alert appears in the admin feed. Kinds with the channel "feed + mail" also go to `SHOP_ALERT_EMAIL`, if it is set.
The language follows `SHOP_NOTIFICATION_LOCALE` ([Languages](setup.md#languages)).

- **Each case reports once:** one feed entry and one mail per kind and reference, even if the case stays open for weeks.
  `refund-missing-at-paypal`, `canceled-order-not-refunded`, `refund-not-recorded` and `capture-after-cancel` show the
  open amount; a new open amount brings a new alert. `refund-missing-at-paypal` waits up to 15 minutes while Medusa
  still waits for PayPal's answer to a refund.
- **Check the feed daily.** It does not remind you. `refund-not-recorded` needs action but comes only in the feed.
- **Track open cases yourself,** for example as tickets. The plugin keeps no "done" state. The open reconciliation cases
  are the lines `[paypal] ALERT reconciliation`, `[paypal] ALERT transaction-search` and
  `[paypal] Payment <id> is still not captured` of the last week: a case of an older payment repeats only as often as
  its session is read, hourly, daily or weekly ([Reconciliation](#reconciliation)).
- **A failed mail comes back only with the same alert.** Medusa sends a notification again only if the earlier one with
  the same key failed. Reconciliation alerts come again the next time the session is read while the case is open.
  Webhook alerts come again only if you [resend the webhook](troubleshooting.md#resend-a-webhook). The feed entry does
  not depend on the mail.

## Reconciliation

The job `reconcile-paypal-payments` compares Medusa with PayPal at every full hour. It runs only if the PayPal provider
is registered in `medusa-config.ts`. You cannot start it by hand. It writes no "run finished" line, so a quiet log does
not prove that it runs.

Each run reads the PayPal order of these payment sessions, 2 at a time:

- **Every hour:** sessions created in the last 6 hours; sessions with an authorized payment, neither captured nor
  canceled, up to 30 days old; sessions whose payment was captured, canceled or refunded in Medusa in the last 6 hours;
  sessions of orders canceled in the last 24 hours; sessions with a transaction in PayPal's
  [Transaction Search](#transaction-search) of the last 7 days that Medusa does not show yet.
- **Once a day:** sessions with a transaction 7 to about 187 days old that Medusa does not show yet (Transaction Search,
  one slice of 7.5 days per hour of the day).
- **Once a week:** every session in the old windows, counted from the session's creation: without payment and order up
  to 7 days, with payment or order up to 30 days, with a captured payment or a payment canceled in the last 30 days up
  to 180 days. The weekly check takes the sessions created in the current hour of the week, so it spreads evenly over
  the week.

In addition, a webhook for a change Medusa does not book (`PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.AUTHORIZATION.VOIDED`,
`PAYMENT.CAPTURE.REVERSED`, `.DECLINED`, `.DENIED`, `PAYMENT.REFUND.FAILED`) reconciles its payment session at once
([setup](setup.md#webhook)). The session is found by the session ID or by the PayPal order, authorization or capture ID
that Medusa stores. If the hourly run reconciles the same session at that moment, the webhook leaves it to the run.

**What is found when.** Compared with reading every PayPal order every hour (earlier versions):

| Finding                                                                 | Found by                                                        | Delay                       |
| ----------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------- |
| Anything about a session of the last 6 hours                            | hourly                                                          | next run, as before         |
| Capture, void or refund in Medusa that PayPal does not show             | hourly for 6 hours after it                                     | next run, as before         |
| Open authorization (uncaptured, expiring, voided at PayPal), to 30 days | hourly                                                          | next run, as before         |
| Canceled order (refund or void missing)                                 | hourly for 24 hours after the cancel                            | next run, as before         |
| Refund, void, reversal, declined capture, failed refund at PayPal       | webhook, at once; else Transaction Search, once PayPal lists it | seconds; else up to 4 hours |
| Capture at PayPal (also after `PENDING`) that Medusa did not book       | Transaction Search                                              | up to 4 hours               |
| A refund Medusa made that failed at PayPal                              | webhook; Transaction Search by the capture ID                   | seconds; else up to 4 hours |
| Transaction of a payment session this database does not know            | Transaction Search                                              | up to 4 hours               |
| Change at PayPal during an outage of up to 7 days                       | Transaction Search, last 7 days                                 | first run after the outage  |
| Change at PayPal during a longer outage                                 | Transaction Search, daily slices                                | within 24 hours after it    |

"Else" is when the webhook is not subscribed, not delivered or fails. PayPal lists a transaction in Transaction Search
up to 3 hours late, so the next run after that finds it. Only these two cases can be later than with the earlier hourly
read of every order: a change at PayPal to a payment older than 6 hours whose webhook did not arrive (up to 4 hours
instead of 1), and a change during an outage longer than 7 days (up to 24 hours after the restart instead of the first
run). Rows that Transaction Search lists without a session ID, such as refunds Medusa made, are matched by the PayPal ID
they reference.

A finding that stays open is read again: hourly while its PayPal transaction changed in the last 7 days, then daily up
to about 187 days, and by the weekly check up to 180 days. The alert itself comes once ([Alert kinds](#alert-kinds)).

**Load.** The number of PayPal calls depends on what changed, not on how many orders exist; calls and run time per run
are in [Reconciliation load](operations.md#reconciliation-load). Once a day, at 00:00 UTC, the run also reads the
webhook subscription ([setup](setup.md#webhook)). Runs never overlap: while one is still going, the next logs
`[paypal] reconciliation skipped: the previous run is still going` on level `warn` and does nothing.

- Findings without an order, `payment-not-recorded` and `capture-without-order-transaction` wait more than 1 hour, so
  that webhooks can arrive first.
- `authorization-uncaptured` comes more than 2 days after the authorization.
- `authorization-expiring` comes in the last 24 hours before PayPal's `expiration_time`, or before day 29 after the
  authorization if PayPal sends none.
- An error in one session or one page of Transaction Search does not stop the others. Missed runs are not repeated; the
  next run reads the last 7 days of Transaction Search again.

What reconciliation does by itself:

- Voids a `CREATED` authorization without an order and without a capture that holds money after more than 1 hour, and
  reports `authorization-without-order`.
- Voids the open authorization of an order canceled more than 1 hour ago, if PayPal shows exactly one authorization,
  `CREATED`, and no capture, and Medusa has no capture of the payment. Otherwise it reports
  `canceled-order-authorization-open`.
- Records refunds made directly in PayPal ([conditions](admin.md#refund)).

With `PAYPAL_RECONCILIATION_AUTO_VOID=false`, reconciliation voids nothing. It reports `authorization-void-disabled` or
`canceled-order-authorization-open` instead. Refunds are still recorded. Voids outside reconciliation still happen, for
example when staff cancel an order.

### Transaction Search

Transaction Search is required ([setup](setup.md#transaction-search)). Each run reads the transactions PayPal lists for
the last 7 days, every page, and one older slice (see above). PayPal lists a transaction up to 3 hours late, and lists
every state of it at the time it changed (for example an authorization again when its status changes). Reconciliation
looks at the newest state of each transaction. It finds the session by the session ID in `custom_field`, or, for a row
without one (such as a refund Medusa made), by the PayPal order, authorization or capture ID the row references.

- Session known, and Medusa already shows the transaction (for example a capture on a captured payment of an open order,
  a refund recorded in Medusa, a void of a canceled payment, a currency conversion): nothing to do.
- Session known, anything else: the PayPal order of the session is read like every other one above.
- An authorization older than 1 hour, still `CREATED`, with a session ID this database does not know: alert
  `authorization-without-session`. It is not voided.
- A capture (`COMPLETED` or `PENDING`) with a session ID this database does not know: alert `capture-without-session`.
  The log line repeats on every run while the transaction is in the 7-day window, then once a day up to about 187 days.

Transaction Search lists the whole PayPal account, also payments of other shops, apps or test setups. Reconciliation
therefore changes nothing at PayPal for a session it does not know; it only reports it. A deleted session of this shop
that holds money is reported by its webhook as `money-for-deleted-session`.

If PayPal refuses Transaction Search to the app, every run logs `[paypal] ALERT transaction-search-not-permitted: …` and
raises the alert `transaction-search-not-permitted` once a day.

## Alert kinds

The grouping follows what each alert says; the plugin sets no deadlines. A `…-payment-link` variant belongs to a payment
link. For those, **never cancel the order**: canceling also refunds the paid main payment.

Webhook events without a text of their own get a default text, in the feed only: `PAYMENT.REFUND.PENDING`,
`RISK.DISPUTE.CREATED` and every `CUSTOMER.DISPUTE.*` other than `CREATED`.

### Act now

Money is at stake: a buyer was charged or a hold ends, PayPal refuses payments, or money flows back.

| Kind                                  | Source             | Channel     | Meaning                                  |
| ------------------------------------- | ------------------ | ----------- | ---------------------------------------- |
| `capture-without-order`               | reconciliation     | feed + mail | Money captured, no order                 |
| `capture-without-session`             | Transaction Search | feed + mail | Money captured for an unknown session    |
| `capture-after-cancel`                | reconciliation     | feed + mail | Money captured for a canceled payment    |
| `canceled-order-not-refunded`         | reconciliation     | feed + mail | Order canceled, capture not refunded     |
| `refund-missing-at-paypal`            | reconciliation     | feed + mail | Refund in Medusa, missing at PayPal      |
| `authorization-expiring`              | reconciliation     | feed + mail | Authorization expires within 24 hours    |
| `authorization-expiring-payment-link` | reconciliation     | feed + mail | The same, for a payment link             |
| `receiving-limit-exceeded`            | provider           | feed + mail | PayPal account at its receiving limit    |
| `money-for-deleted-session`           | webhook            | feed + mail | PayPal holds money for a deleted session |
| `PAYMENT.CAPTURE.REVERSED`            | webhook            | feed + mail | Chargeback                               |
| `PAYMENT.REFUND.FAILED`               | webhook            | feed + mail | Refund failed at PayPal                  |
| `CUSTOMER.DISPUTE.CREATED`            | webhook            | feed + mail | Buyer opened a dispute                   |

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

| Kind                                | Source             | Channel     | Meaning                                    |
| ----------------------------------- | ------------------ | ----------- | ------------------------------------------ |
| `payment-pending-without-order`     | reconciliation     | feed + mail | PayPal reviews the payment, no order       |
| `authorization-without-session`     | Transaction Search | feed + mail | Authorization of an unknown session, kept  |
| `capture-not-recorded`              | reconciliation     | feed + mail | Captured at PayPal, not in Medusa          |
| `canceled-order-authorization-open` | reconciliation     | feed + mail | Order canceled, authorization open         |
| `refund-not-recorded`               | reconciliation     | feed        | PayPal refund not recorded in Medusa       |
| `authorization-void-disabled`       | reconciliation     | feed + mail | Orphaned authorization kept, not voided    |
| `authorization-without-order`       | reconciliation     | feed + mail | No order; authorization voided             |
| `void-failed`                       | provider           | feed + mail | PayPal did not confirm a void              |
| `transaction-search-not-permitted`  | reconciliation     | feed + mail | PayPal app lacks Transaction Search, daily |
| `webhook-events-missing`            | reconciliation     | feed + mail | Webhook lacks required events, daily       |
| `PAYMENT.CAPTURE.PENDING`           | webhook            | feed        | PayPal reviews a capture                   |

### No action

| Kind                           | Source       | Channel     | Meaning                                   |
| ------------------------------ | ------------ | ----------- | ----------------------------------------- |
| `payment-link-declined`        | payment link | feed + mail | Payment-link payment declined             |
| `approval-for-deleted-session` | webhook      | feed        | Approval for a deleted session, no charge |

## Beyond the alert text

**`capture-after-cancel`.** The admin cannot refund a canceled payment; refund in PayPal. Afterwards reconciliation
reports `refund-not-recorded` once, and logs `[paypal] ALERT reconciliation refund-not-recorded` each time it reads the
session ([Reconciliation](#reconciliation)). This is expected; ignore it.

**`canceled-order-not-refunded`.** You can also refund in the admin, on the payment. The refund route works on canceled
orders.

**Expired authorizations** are not reported as `authorization-lost-at-paypal`. That kind needs PayPal to show the
authorization as voided or denied, or the PayPal order as voided. After the expiry, the log lines of
`authorization-uncaptured` and `authorization-expiring` repeat every hour until the session is 30 days old, without a
new feed entry. Capture then fails ([Capture](admin.md#capture)).

**`PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.DENIED`.** An order exists only if the capture ran after the purchase, in
manual-capture mode.

**Disputes and reversals:** [Disputes and reversals](admin.md#disputes-and-reversals).

**`void-failed` without an order.** After aborted cart completion, reconciliation voids the authorization after more
than 1 hour and reports `authorization-without-order`. If that void fails too, no new feed entry or mail comes, only
`[paypal] ALERT void-failed {…}` and `[paypal] reconciliation failed for session …` on every run. Then void the
authorization at PayPal yourself, for example with PayPal's `POST /v2/payments/authorizations/<id>/void`.

**`refund-not-recorded`:** details in
[Record a refund by hand](troubleshooting.md#record-a-refund-by-hand-for-developers).

## Log lines

**Alert on level `error`.** Lines on level `warn` are hints. `authorization-without-order`,
`approval-for-deleted-session`, `receiving-limit-exceeded` and `payment-link-declined` write no `error` line.

Alerts that also appear in the log:

- `[paypal] ALERT reconciliation <kind> {…}` (error): each time reconciliation reads the session while the case is open.
- `[paypal] ALERT transaction-search <kind> {…}` (error): on every run while the transaction is in the 7-day window,
  then once a day up to about 187 days.
- `[paypal] ALERT webhook-events-missing: …` (error): once a day, in the run at 00:00 UTC.
- `[paypal] ALERT webhook {…}` (error): on every delivery.
- `[paypal] ALERT void-failed {…}` and `[paypal] ALERT deleted-session {…}` (error).
- `[paypal] Payment <id> is still not captured; …` (warn): `authorization-uncaptured`, on every run.
- `[paypal] Payment <id> is still not captured and its authorization expires within a day; …` (warn):
  `authorization-expiring`, on every run.
- `[paypal] reconciliation voided authorization … of session …: no Medusa order exists` (info):
  `authorization-without-order`.
- `[paypal] Webhook … ignored: payment session … was deleted` (info): with `CHECKOUT.ORDER.APPROVED` also
  `approval-for-deleted-session`; otherwise PayPal holds no money for the deleted session. Harmless.

Only in the log, with no feed entry:

- `[paypal] ALERT delete {…}` (error): Medusa wanted to delete a payment session while PayPal holds money for it
  (`authorization_id` or `capture_id` in the line). The provider refuses with
  `PayPal order <id> holds authorization <id> (<status>); this payment cannot be replaced while PayPal holds the money; do not pay again`
  (`capture` instead of `authorization` if PayPal holds a capture), and the session stays. The line comes also without
  `authorization_id` when the void of an authorization failed; the session is then deleted and the line carries `error`.
  Check the payment in PayPal. The provider asks PayPal only for a session that may hold money (`payment_requested_at`
  in its data, or an order status past approval). If it cannot read the order, it raises no alert but fails the deletion
  with the error of PayPal, and the session stays: Medusa logs
  `Encountered an error when trying to delete payment session - <id> - Error: <PayPal's error>` (for example
  `Error: PayPal get order failed: 503 SERVICE_UNAVAILABLE (debug id …)`) and answers 500
  `Could not delete all payment sessions`. For PayPal's 404 with the issue `INVALID_RESOURCE_ID` or `RESOURCE_NOT_FOUND`
  it deletes the session: an order PayPal does not know holds no money. A 404 without that issue (a proxy, an HTML page)
  counts as an error.
- `[paypal] Cancel refused for session …` (error): PayPal has a capture. Check whether Medusa refunded.
- `[paypal] reconciliation failed for session …` (error): every time the session is read. With `404` (warn), PayPal does
  not know the order; for an unknown order ID the line ends with `404 INVALID_RESOURCE_ID (debug id …)`. Harmless.
- `[paypal] reconciliation could not void the authorization …` (error): `canceled-order-authorization-open` follows.
- `[paypal] reconciliation could not record PayPal refund …` (warn): `refund-not-recorded` follows.
- `[paypal] transaction-search failed …` (error): for a page, a transaction or the session lookup; the next runs try
  again while it is in the 7-day window, and the daily slices after that.
- `[paypal] webhook check failed: …` (error): the daily check could not read the webhook, for example because
  `webhook_id` is wrong.
- `[paypal] reconciliation failed for webhook …` (error): a webhook asked for reconciliation, but the session lookup
  failed; Transaction Search finds the change later.
- `[paypal] Reconcile event failed: …` (warn): the same, the event could not be emitted.
- `[paypal] PAYPAL_TRANSACTION_SEARCH no longer has an effect: …` (info): once per process; remove the variable.
- `[paypal] ALERT transaction-search-not-permitted: …` (error): the PayPal app lacks Transaction Search, on every run
  ([setup](setup.md#transaction-search)).
- `[paypal] reconciliation skipped: the previous run is still going …` (warn): the previous hourly run is still going.
  The lock ends with that run; a crashed process leaves none behind (on Redis an `execute` key stays until its lease
  runs out, 60 s by default; [Operations](operations.md#reconciliation-load)).
- `[paypal] Webhook rejected: PayPal did not confirm the signature; …` (error):
  [Webhooks are rejected](troubleshooting.md#webhooks-are-rejected).
- `[paypal] Webhook processing failed: …` (warn): webhook not processed, for example during a PayPal outage. The line
  names the event. If it says `Medusa retries the event`, Redis runs it again
  ([failed webhooks](operations.md#failed-webhooks)); otherwise [resend it](troubleshooting.md#resend-a-webhook).
- `[paypal] Webhook dropped: no PayPal signature headers; …` (warn): scanners send these too. If the line names a PayPal
  event type, a reverse proxy strips the `paypal-*` headers.
- `[paypal] Alert event failed: …` (warn) and `[paypal] could not emit alert …` (error): no feed entry, no mail.
- `[paypal] reconciliation voided authorization … of session …: its order is canceled` (info): reconciliation released
  the authorization of a canceled order.
- `[paypal] reconciliation leaves session … to the next run: … is not settled yet` (info): the cancel or a capture is
  less than 1 hour old, or the case changed during the run. The next run looks again.
- `[paypal] reconciliation recorded PayPal refund …` (info): a refund made in PayPal is now recorded in Medusa.
- `[paypal] Voided authorization … of deleted session …` (info): Medusa deleted a payment session, the plugin voided its
  authorization.
- `[paypal] Webhook … ignored: payment session … was declined and deleted` (info): harmless.
- `[paypal] could not record funding source "…" of payment session …` or `… of cart …` (warn): the admin does not show
  which PayPal payment method the buyer used. The payment is not affected.
- `[paypal] could not store the last reconciliation run: …` (warn): the
  [PayPal status page](admin.md#paypal-status-page) does not show this run.
- `[paypal] status check failed: …` (error): the [PayPal status page](admin.md#paypal-status-page) shows
  `unexpected error, see the server log`; this line names the error.
- `[shop] SHOP_ALERT_EMAIL is not set, …` (warn): a mail alert went only to the feed.
- `[shop] SHOP_NOTIFICATION_LOCALE "<tag>" is not supported (de, en), …` (warn): [Languages](setup.md#languages).
- `An error occurred while processing paypal.alert:` (warn with Redis, error without): Medusa failed to write the feed
  entry or send the mail; the next line names the reason. With Redis,
  `One or more subscribers of paypal.alert failed. Retrying is not configured. …` follows. The same with
  `payment_link.created` concerns the payment link mail.

## When nothing is reported

- A webhook without signature headers logs only `Webhook dropped`, one with headers but without PayPal's confirmation
  only `Webhook rejected`. PayPal still counts the delivery as successful, because Medusa answers 200 before the check,
  and PayPal takes any 2xx as success ([PayPal docs](https://developer.paypal.com/api/rest/webhooks/)).
- A lost alert webhook, after a restart without Redis or for an event you did not subscribe to: no reconciliation
  catches up disputes. A reversed capture is reported only as `capture-missing-at-paypal`, once reconciliation reads the
  session.
- Changes at PayPal whose Transaction Search row is older than about 187 days, if reconciliation missed them until then,
  are neither recorded nor reported ([Refund](admin.md#refund)).
- Changes at PayPal that Transaction Search lists without a session ID and without a PayPal ID Medusa stores, on
  payments older than 6 hours, wait for the webhook or the weekly check; on payment sessions older than 180 days the
  weekly check no longer reads them.
- An ordinary decline at checkout, a refused refund or a failed capture in the admin shows only an error message.
