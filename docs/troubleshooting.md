# Troubleshooting

For shop staff and developers who face a specific problem. Each section starts from a symptom and lists the steps.
Sections marked "for developers" need curl or SQL.

## Tools (for developers)

**Admin token** for the admin API (Medusa standard; replace the placeholders):

```sh
curl -s -X POST "https://<backend>/auth/user/emailpass" \
  -H "Content-Type: application/json" --data '{"email":"<admin-email>","password":"<password>"}'
# Response: {"token":"<admin-token>"}; in every further call: -H "Authorization: Bearer <admin-token>"
```

**From PayPal to Medusa.** The details of a PayPal transaction or PayPal order show the payment session ID `payses_…` as
`custom_id`. Refunds made through Medusa carry `custom_id` = `medusa-refund.<idempotency key>` at PayPal, or
`medusa-refund.<SHA-256 of the key>` if the key is long or has other characters than letters, digits and `_.,-`. Find
the payment:

```sh
curl -s -H "Authorization: Bearer <admin-token>" \
  "https://<backend>/admin/payments?payment_session_id=<payses_…>&fields=%2Bdata"
```

An empty list means Medusa has no payment for this session. The payment names its `payment_collection_id`. To find its
order, query the database. Example for PostgreSQL with the schema of Medusa 2.23.2, read-only:

```sql
-- Example: session, payment, cart and order for a session ID or PayPal ID
select s.id as session_id, s.status, s.data->>'paypal_order_id' as paypal_order_id, s.data->>'status' as paypal_status,
       p.id as payment_id, p.captured_at, p.canceled_at, cpc.cart_id, opc.order_id
from payment_session s
left join payment p on p.payment_session_id = s.id
left join cart_payment_collection cpc on cpc.payment_collection_id = s.payment_collection_id and cpc.deleted_at is null
left join order_payment_collection opc on opc.payment_collection_id = s.payment_collection_id and opc.deleted_at is null
where s.id = '<payses_…>'   -- or: s.data->>'paypal_order_id' = '<PayPal order ID>'
                            -- or: p.data->>'capture_id' = '<PayPal capture ID>'
```

## Money taken, but no order

In PayPal, an authorization only reserves money. A capture with status `COMPLETED` has charged it. A `PENDING` capture
is not complete yet; PayPal names the reason in its `status_details.reason`.

1. In PayPal, find the buyer's transaction. Note status and `custom_id`.
2. **Authorization without order:** nothing was charged. Reconciliation voids it after more than 1 hour and reports
   `authorization-without-order`; with `PAYPAL_RECONCILIATION_AUTO_VOID=false` it only reports
   `authorization-void-disabled`. Tell the buyer that the authorization will be released and ask them to order again.
3. **`PENDING`:** do not refund and do not let the buyer pay again. The order is created with the webhook
   `PAYMENT.CAPTURE.COMPLETED` once PayPal completes the capture. The reason is in the capture's
   `status_details.reason`. With `RECEIVING_PREFERENCE_MANDATES_MANUAL_ACTION`, accept the payment in the PayPal
   account: PayPal keeps a payment in a currency the account does not hold pending until it is accepted
   ([PayPal docs](https://developer.paypal.com/api/nvp-soap/currency-codes)).
4. **`COMPLETED`:** search Medusa with the payment session ID ([tools](#tools-for-developers)).
   - Order exists: nothing to do. Point the buyer to the order.
   - Session exists, no order: [resend the webhook](#resend-a-webhook) `PAYMENT.CAPTURE.COMPLETED` and check again after
     a few seconds. If no order appears, refund in PayPal and inform the buyer.
   - Session unknown: the session was deleted, or it was created after a backup that has since been restored, or it
     belongs to another shop on the same PayPal account. Refund in PayPal and inform the buyer.
5. If an alert already reported it (`capture-without-order`, `money-for-deleted-session`), follow the
   [alert](alerts.md).
6. If no webhook gets recorded at all, check for [rejected webhooks](#webhooks-are-rejected).

The backend prevents a second payment for the same cart. While PayPal holds money
([which PayPal states count](storefront.md#paypal-holds-money)), it refuses changes and a new payment with
`PayPal already holds a payment for this cart …`.

## Webhooks are rejected

A wrong `PAYPAL_WEBHOOK_ID` causes no error at startup and no alert. The log shows `[paypal] Webhook rejected: …` for
each webhook. If the PayPal app does not know the ID, the daily webhook check at 00:00 UTC also logs
`[paypal] webhook check failed: …`, and the [PayPal status page](admin.md#paypal-status-page) shows the webhook check as
failed. Other signs:

- Buyers who close the tab after approval get no order. Nothing was charged, and nothing is reported.
- If cart completion breaks off after the capture, the webhook cannot repair it. Reconciliation reports the case after 1
  hour.
- Webhook alerts do not arrive: disputes, reversals, declined or pending captures, failed refunds.

Fix: set `PAYPAL_WEBHOOK_ID` to the ID of the webhook in the PayPal app, restart the backend and
[resend the webhooks](#resend-a-webhook). To check, use the test purchase with a closed tab from the
[quick start](../README.md#quick-start), step 10.

If PayPal shows the deliveries as failed with HTTP 400, the provider is not registered. The log then shows
`Payment webhook error: Payment provider pp_paypal_paypal is not configured`. Check the payment module entry and
`PAYPAL_CLIENT_ID` ([`medusa-config.ts`](setup.md#medusa-configts)).

## No alert mails

1. Search the log for `[shop] SHOP_ALERT_EMAIL is not set`: the variable is missing.
2. Search the log for `An error occurred while processing paypal.alert:`. The next line names the reason
   ([log lines](alerts.md#log-lines)).
3. For developers: look at the stored mails. Medusa stores every notification with its status (`pending`, `success`,
   `failure`):

   ```sh
   curl -s -H "Authorization: Bearer <admin-token>" \
     "https://<backend>/admin/notifications?channel=email&order=-created_at&fields=%2Bstatus"
   ```

4. For developers: send a test mail. The plugin has no route or command for this. Add a script to the shop and run it
   with `npx medusa exec ./src/scripts/test-alert-mail.ts`:

   ```ts
   import type { ExecArgs } from '@medusajs/framework/types';
   import { Modules } from '@medusajs/framework/utils';

   // Example: sends a mail through the same channel and template as the alert mails
   export default async function testAlertMail({ container }: ExecArgs) {
     await container.resolve(Modules.NOTIFICATION).createNotifications([
       {
         to: process.env.SHOP_ALERT_EMAIL ?? '',
         channel: 'email',
         template: 'paypal-alert',
         data: { subject: 'PayPal alert: test', text: 'Test mail of the alert channel.' },
       },
     ]);
   }
   ```

5. Does reconciliation run at all? Without the PayPal provider in `medusa-config.ts` it does nothing. An open case
   writes a line every time its session is read ([log lines](alerts.md#log-lines)); how often that is, see
   [Reconciliation](alerts.md#reconciliation). Without open cases the log shows nothing. The
   [PayPal status page](admin.md#paypal-status-page) shows the last run under "Last reconciliation", if the job runs in
   the same backend process or the processes share a cache.
6. Search the log for `[paypal] Alert event failed` and `[paypal] could not emit alert`: the alert was not emitted, so
   there is neither feed entry (notification behind the bell in the admin) nor mail. A reconciliation alert comes again
   the next time the session is read. For a webhook alert, [resend the webhook](#resend-a-webhook).

Alerts whose mail failed come back only with the same alert ([details](alerts.md#how-alerts-arrive)).

## Transaction Search not permitted

The alert `transaction-search-not-permitted` or the log line `[paypal] ALERT transaction-search-not-permitted` means
that PayPal answers 403 to the plugin's Transaction Search.

1. In the PayPal developer dashboard, open the REST app whose client ID is in `PAYPAL_CLIENT_ID` (live or sandbox, as
   `PAYPAL_ENVIRONMENT` says). Under its features, enable "Transaction Search" and save.
2. Access tokens issued before the change keep the old permissions until they expire, up to 9 hours, and a new token
   request can return the same token ([PayPal](https://developer.paypal.com/community/blog/PayPal_AG_Grid_Part_1/)). The
   line stops at the first hourly run in which PayPal allows the search.
3. Until then, reconciliation reads only sessions of the last 6 hours, open authorizations, recent changes in Medusa,
   canceled orders and the sessions webhooks name, the rest once a week ([Reconciliation](alerts.md#reconciliation)).
   Changes from that time that PayPal lists in the last 7 days are caught up at once; older ones within a day by the
   daily slices.

## Webhook events missing

The alert `webhook-events-missing` or the log line `[paypal] ALERT webhook-events-missing` names the
[required events](setup.md#webhook) the webhook of the app does not send. In the PayPal developer dashboard, open the
REST app, edit the webhook whose ID is in `PAYPAL_WEBHOOK_ID` and tick them. The check runs once a day at 00:00 UTC, so
the alert stops the day after. Until then, reconciliation finds some of these changes only through Transaction Search,
in a later hourly run, and dispute alerts do not arrive at all.

## Resend a webhook

When an alert advises it, or after an outage.

1. In the PayPal developer dashboard, open the Webhook Events dashboard, in the live or sandbox view that matches the
   environment. PayPal names it as the place to resend failed deliveries
   ([PayPal docs](https://developer.paypal.com/api/rest/webhooks/)). PayPal's API resends any event by its ID:
   `POST /v1/notifications/webhooks-events/<event ID>/resend`.
2. Find the event by the ID from the alert:

   | Event                           | Resource ID =      |
   | ------------------------------- | ------------------ |
   | `PAYMENT.CAPTURE.COMPLETED`     | `capture_id`       |
   | `PAYMENT.AUTHORIZATION.CREATED` | `authorization_id` |
   | `CHECKOUT.ORDER.APPROVED`       | `paypal_order_id`  |

   Resend soon after the outage.

3. Resend. Medusa processes the event about 5 s after it arrives.
4. Check the result in the admin: the order or payment exists. The next reconciliation run confirms it: the
   `[paypal] ALERT reconciliation` line for this session is gone.

## Record a refund by hand (for developers)

Only when Medusa shows less refunded than PayPal. This is the case with the alert `refund-not-recorded`, or when
reconciliation missed the refund ([limit](admin.md#refund)). **Do not use the refund button in the admin:** it starts a
new refund at PayPal, and while PayPal holds an unrecorded refund the provider rejects it with 400. Recording through
the API with the key `paypal-refund:<refund ID>:<amount>` only books the refund; PayPal pays nothing.

Example with invented values: order of 49.90 €, 12.50 € refunded in the PayPal account.

1. Read the alert: `session_id: payses_01ABC…`, `capture_id: 3C679366HH908993F`, open amount 12.50 EUR.
2. In PayPal, look at the refunds of capture `3C679366HH908993F`: one refund `1JU08902781691411`, 12.50 EUR,
   `COMPLETED`.
3. In Medusa, look at the recorded refunds:

   ```sh
   curl -s -H "Authorization: Bearer <admin-token>" \
     "https://<backend>/admin/payments?payment_session_id=payses_01ABC…"
   ```

   Result: payment `pay_01XYZ…`, `refunds` empty. The list includes refunds by default. So Medusa shows 12.50 € less.

4. Record it. The amount is in the major currency unit and equals the amount of the PayPal refund:

   ```sh
   curl -s -X POST -H "Authorization: Bearer <admin-token>" -H "Content-Type: application/json" \
     --data '{"amount":12.5,"idempotency_key":"paypal-refund:1JU08902781691411:12.50"}' \
     "https://<backend>/admin/payments/pay_01XYZ…/refund"
   ```

   The provider records only if the refund belongs to this capture, is `COMPLETED`, is not yet recorded and the amount
   matches. Otherwise it answers 400 with a reason, and nothing is booked.

5. If the provider names a smaller amount to send, send that amount and put it into the key as well. Medusa refuses a
   key it already knows with a different amount, even after a failed attempt. Everything after the second `:` is ignored
   by the provider.

Afterwards the lock against new Medusa refunds of this payment is lifted.

## Customer does not pay the payment link

The plugin has no reminder and no deadline.

- **Remind:** create the link again in the widget. It returns the same link. Send it to the customer yourself; a second
  mail goes out only if the open amount changed or the first mail failed.
- **What stays open:** the open collection blocks neither shipping nor further edits or returns. The edit lock applies
  only to authorized PayPal payments. The link stays valid; the token does not expire.
- **Close it**, as agreed with the customer:
  - Paid another way, for example by bank transfer: mark the collection as paid in Medusa. The link then shows the
    payment as paid and answers a payment attempt with 409. Medusa allows this only while the collection's status is
    `not_paid` (otherwise `Can only mark 'not_paid' payment collection as paid`). A declined or unfinished PayPal
    attempt leaves that status; an authorized PayPal payment changes it. If the plugin is working on the collection's
    payment at that moment, for example completing a payment through the link, marking as paid waits up to 30 seconds
    for it.
  - The extra amount is dropped: lower the total with another order edit. How Medusa adjusts the open collection is not
    tested. Check the open payment widget afterwards.
  - The whole order is dropped: cancel the order. This also refunds the main payment.

## After an outage

This applies to an outage, restart or crash of the backend.

1. **Webhooks:** Medusa accepts webhooks with 200 as soon as the backend is reachable, and processes them in the
   background, with Redis in up to 3 attempts, without Redis in one. If the backend was unreachable or answered with a
   status other than 2xx, for example a proxy with 502 or 503, PayPal retries each delivery up to 25 times over 3 days
   ([PayPal docs](https://developer.paypal.com/api/rest/webhooks/rest/)). Check the delivery status of the events from
   the outage in the dashboard and [resend](#resend-a-webhook) the failed ones.
2. **Without Redis,** webhooks that were accepted in the seconds before the restart but not yet processed are also lost.
   PayPal counts them as delivered, because the backend answered 2xx, and does not send them again. Reconciliation
   reports missing records. Check disputes and reversals of that time in the PayPal account.
3. **Buyers who approved during the outage:** nothing was charged as long as completion did not run. If
   `CHECKOUT.ORDER.APPROVED` arrives later, Medusa completes the purchase then, so the order is created later.
4. **Reconciliation:** the next run reads the changes PayPal lists for the last 7 days, so an outage of up to 7 days is
   caught up at once (changes PayPal lists up to 3 hours late, in a later run). After a longer outage, the daily slices
   find the rest within 24 hours. After the next full hour, look at feed and log.
5. **Deleted sessions:** a webhook for a session that the database no longer holds gives `money-for-deleted-session` if
   PayPal holds money for it, or `approval-for-deleted-session` for an approval, also after a restart and in every
   backend process. It is not passed to Medusa. A webhook lost in the outage reports nothing; Transaction Search then
   reports the transactions of sessions the database does not know as `capture-without-session` or
   `authorization-without-session`, without telling deleted sessions of this shop from other shops on the account.
6. **Completion that ran during the crash:** with Redis and the event bus settings of [Redis](setup.md#redis), a retry
   of the webhook records the payment once Medusa's lock on the cart has expired, after up to 120 s. Without Redis, a
   webhook accepted before the crash is lost. Reconciliation then reports the case after 1 hour, for example
   `payment-not-recorded`, `capture-without-order-transaction` or `capture-without-order`.

**PayPal unreachable** while the backend runs:

| Where                             | Effect                                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Checkout                          | No payment session; the component shows an error with a retry button                                                             |
| Cart with a paid payment session  | Changes fail with 500; the cart stays unchanged                                                                                  |
| Cart whose charge got no answer   | The same, once `data.payment_requested_at` is set (it stays)                                                                     |
| Capture, refund in the admin      | Error `PayPal <call> failed: 0 NETWORK_ERROR` or another [PayPal error](reference.md#paypal-errors), possibly with a debug ID    |
| Cancel in manual-capture mode     | Order canceled, alert `void-failed`                                                                                              |
| Abandoning a payment-link payment | 409, PayPal did not answer the check; try again later                                                                            |
| Incoming webhook                  | `[paypal] Webhook processing failed: …` (warn); [failed webhooks](operations.md#failed-webhooks)                                 |
| Reconciliation                    | `[paypal] reconciliation failed for session …` per session, `[paypal] transaction-search failed for page …`; later runs catch up |

## After a database restore

A restore is unlikely, but reconciliation then acts on the old state. In manual-capture mode it voids authorizations of
orders created after the backup. **Before the first start after a restore, set
`PAYPAL_RECONCILIATION_AUTO_VOID=false`.** Reconciliation then voids nothing at PayPal and only reports
(`authorization-void-disabled`, `canceled-order-authorization-open`). The switch does not stop the provider: if a buyer
from the gap changes the restored cart or starts a new payment there, Medusa deletes the old payment session, and the
provider voids its authorization.

What reconciliation does with the old state:

- **Manual capture, without the switch:** orders created after the backup are missing. Their sessions are in the backup
  without an order if they were created before the backup. If their authorization is still open at PayPal and older than
  1 hour, reconciliation voids it at the next full hour after the start and reports `authorization-without-order`. The
  money of these orders can then no longer be captured.
- **Auto-capture:** only reports, no action (`capture-without-order`).
- Captures in the admin after the backup: `capture-not-recorded`. Capture in the admin; PayPal does not capture again.
- Orders canceled after the backup are active again. In manual-capture mode reconciliation reports
  `authorization-lost-at-paypal`; cancel the order again. In auto-capture mode first record the refund by hand (next
  point), then cancel; Medusa then refunds nothing more.
- Medusa refunds after the backup: `refund-not-recorded`.
  [Record them by hand](#record-a-refund-by-hand-for-developers). Refunds made directly in PayPal are recorded
  correctly.
- **Transaction Search** reports payments of sessions the database does not know at all (`capture-without-session`,
  `authorization-without-session`); it never voids them.
- **When:** reconciliation reads changes PayPal lists for the last 7 days at the next run, older ones up to about 187
  days within a day, and sessions of the last 6 hours. Restored sessions whose PayPal side did not change since come up
  only in the weekly check, spread over a week. Do not wait for it: work through the list of step 2.

Steps:

1. Before the start, set `PAYPAL_RECONCILIATION_AUTO_VOID=false`.
2. In PayPal, list the payments between backup and restore (`custom_id` = payment session ID).
3. To save orders from the gap, [resend the webhook](#resend-a-webhook) for every payment of the gap whose session the
   backup knows: `CHECKOUT.ORDER.APPROVED`, `PAYMENT.AUTHORIZATION.CREATED` or `PAYMENT.CAPTURE.COMPLETED`. Medusa then
   completes the cart if amount and shipping address still match. This path follows from the code and is not tested in
   the sandbox.
4. Medusa does not record payments for sessions the backup does not know, not even by webhook. Refund or void them in
   PayPal and inform the buyers.
5. If clarification takes longer, start the backend without PayPal ([running without PayPal](setup.md#medusa-configts)).
   Or do not start the backend until it is clear. Without the provider, Medusa answers webhooks with 400; resend them
   afterwards.
6. After the first run, check every alert in PayPal before you act in the admin.
7. Remove `PAYPAL_RECONCILIATION_AUTO_VOID` only when the gap is resolved. Automatic voiding is then active again.
