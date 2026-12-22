# Working in the admin

For shop staff who work with PayPal orders in the Medusa admin. It explains the capture mode and how to capture, refund,
cancel, use payment links, read fees, handle disputes and read the PayPal status page.

## Terms

| Term                                     | Meaning                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Authorization                            | PayPal reserves the amount on the buyer's account but does not charge it.                                  |
| Capture (admin button "Capture payment") | PayPal charges the amount.                                                                                 |
| Void                                     | Releases an authorization. No money moves.                                                                 |
| `PENDING`                                | PayPal accepted a capture or authorization but has not completed it yet, for example during a review.      |
| Payment collection                       | What is to be paid for a cart or order. An order can have several.                                         |
| Payment session                          | One payment attempt in a collection, linked to one PayPal order. ID `payses_…`.                            |
| Payment link                             | A link to the storefront page `/pay/<id>` where the customer pays the open amount of an order with PayPal. |
| Main payment                             | The payment from the checkout, as opposed to a payment through a payment link.                             |
| Reconciliation                           | The hourly job that compares Medusa with PayPal ([details](alerts.md#reconciliation)).                     |
| Feed                                     | The notifications behind the bell in the Medusa admin.                                                     |
| Order                                    | The Medusa order.                                                                                          |
| PayPal order                             | PayPal's object for one payment session. It is not a Medusa order.                                         |

In PayPal, the payment session ID appears as `custom_id` of the PayPal order.

## Capture mode

The provider option `auto_capture` sets the mode; the setup reads it from `PAYPAL_AUTO_CAPTURE`. This page calls `true`
**auto-capture** (the default) and `false` **manual capture**.

|                                          | Auto-capture                                         | Manual capture                                                      |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| When PayPal charges                      | At checkout                                          | When someone captures in the admin                                  |
| Work in the admin                        | None                                                 | Capture every order, always in full                                 |
| Deadline                                 | –                                                    | See below                                                           |
| Reminder                                 | –                                                    | Alert after 2 days without capture                                  |
| Edit lock                                | Only for sessions from manual mode                   | Until capture ([Edit lock](#edit-lock))                             |
| Deliver less than ordered                | Partial refund                                       | Capture in full first, then partial refund                          |
| Canceling the order                      | Medusa refunds the capture                           | The provider voids the authorization                                |
| Payment link                             | The payment is captured                              | The payment is authorized; capture it later                         |
| Order confirmation on `payment.captured` | When the webhook `PAYMENT.CAPTURE.COMPLETED` arrives | Only at capture ([Order confirmation](setup.md#order-confirmation)) |

**Deadline in manual capture.** Capture authorized payments daily, at the latest after 3 days.

- Day 0: the buyer authorizes.
- After 2 days without capture: alert [`authorization-uncaptured`](alerts.md#before-the-authorization-expires), in the
  feed and, if `SHOP_ALERT_EMAIL` is set, by mail.
- After 3 days: PayPal's honor period ends. At capture, the provider re-authorizes first.
- Less than 1 day before the authorization's `expiration_time`: alert [`authorization-expiring`](alerts.md#act-now). If
  PayPal does not report the time, the plugin assumes 29 days after the authorization.
- After `expiration_time`: capture fails ([Capture](#capture)).

**Exception in auto-capture.** If PayPal reports the capture as `PENDING`, the order is created only when PayPal
confirms the capture with the webhook `PAYMENT.CAPTURE.COMPLETED`.

**Switching the mode.** Change the option or the variable and restart the backend. The mode is set when a payment
session is created and applies only to new sessions. After switching from manual to auto-capture, you must still capture
already authorized payments in the admin. Edit lock and reminder still apply to them.

## Capture

Only in manual-capture mode. In the admin, click "Capture payment" ("Capture" on small screens) on the payment.

- The plugin always captures the full amount. A smaller amount is rejected with 400:
  `PayPal payments can only be captured in full: <open> is open, <amount> was requested; omit the amount or send the open amount`.
  Return parts with a partial refund afterwards.
- If the authorization is older than 3 days, the provider re-authorizes. If PayPal refuses, it captures the existing
  authorization.
- If the authorization has expired, capture fails with
  `PayPal authorization <id> expired or voided, the payment can no longer be captured; …`. For a checkout order, cancel
  it and let the buyer order again. For a payment link, [abandon the payment-link payment](#payment-links).
- If the admin shows `PayPal capture <id> is still pending at PayPal; …`, do not capture again. The webhook
  `PAYMENT.CAPTURE.COMPLETED` records the capture.
- If PayPal still reviews the authorization (`PENDING`), capture fails. Capture again once PayPal has approved it.
- **Never capture partially in the PayPal account.** The provider takes over PayPal's first capture without checking its
  amount, so Medusa can record more as captured than PayPal holds.

## Refund

- Refund through Medusa: in the admin, or with `POST /admin/payments/<payment_id>/refund`. Do not refund in the PayPal
  account.
- **Do not submit twice.** The admin sends no idempotency key, so a second submit refunds a second time. If in doubt,
  check PayPal first. The API route accepts `idempotency_key`; a retry with the same key refunds only once.
- `payment_refund_busy` has two meanings, and in both nothing was refunded and nothing was started. Retrying with the
  same `idempotency_key` is safe in both.
  - Another refund of the same payment is still running: the second one waits up to 30 s (on the Postgres locking
    provider about 5 s if another process runs the first one, with the `lock_timeout` that
    [several processes need](setup.md#postgres-locking-with-several-processes)) and then fails with 409 and the text
    `Another refund of payment <id> is still running, this refund was not started; …`. Check the refunds of the payment
    first, then send again. A refund whose connection the backend sees close while it waits (page closed) is not started
    either. The backend does not see every abort: a connection that drops without closing, or a proxy that keeps its
    connection to the backend open, still refunds. So after any aborted refund, check the refunds of the payment before
    you send it again.
  - At most 2 refunds of PayPal payments run or wait for their lock at once per backend process (a double click on one
    payment takes both places). A third answers 409 at once with the text
    `2 refunds of PayPal payments are already running or waiting in this server process, this refund was not started; …`.
    Send it again a few seconds later.
- Medusa refuses more than captured minus refunded. If PayPal refuses, for example during a dispute, the backend answers
  400 `PayPal refund failed: 422 <reason> …; PayPal refunded nothing of <amount> <currency>`. No money moved.
- The plugin also refunds PayPal payments on canceled orders through this route, although Medusa itself would refuse
  there (it still refuses for other providers). It records the refund in the order's transactions and fires
  `payment.refunded`. Unlike Medusa's own refund, it books no credit line for the part of the refund that exceeds what
  the order owes the customer.
- **Do not cancel an order while a refund of the same order is running.** The cancel route and
  `POST /admin/workflows-executions/cancel-order/run` refund without the lock against concurrent refunds. If they
  overlap with another refund of the same payment, Medusa can lose a refund ID. The lock against unrecorded PayPal
  refunds then blocks further refunds.

**Refunded in PayPal after all.** Reconciliation records the refund in Medusa without refunding again, as soon as the
webhook `PAYMENT.CAPTURE.REFUNDED` arrives. Without the webhook, it takes longer: PayPal lists the refund in Transaction
Search up to 3 hours late, and the next hourly run after that records it. Conditions: the order exists, the payment is
captured in Medusa, the refund is `COMPLETED` at PayPal, and the refunds to record add up to no more than what PayPal
refunded and Medusa has not recorded. The age of the payment does not matter.

- Until it is recorded, the provider rejects every new Medusa refund of this payment with 400 and names the unrecorded
  PayPal refund. This lock ends only when the PayPal refund appears in Medusa, automatically or
  [by hand](troubleshooting.md#record-a-refund-by-hand-for-developers).
- The refund gets the note `PayPal refund <id> recorded from PayPal` and no refund reason. Recording fires Medusa's
  event `payment.refunded`, on canceled orders too. The plugin sends no mail for it. If you send a customer mail on
  `payment.refunded`, it goes out here too.
- If recording fails, the alert `refund-not-recorded` follows, in the feed only.
- **Limit:** without the webhook, reconciliation finds the refund through Transaction Search hourly for 7 days after the
  refund, then once a day up to about 187 days. If the PayPal app lacks Transaction Search, the weekly check records it,
  for payment sessions up to 180 days old. Otherwise unrecorded ones are not reported; record them by hand.

## Cancel

- **Auto-capture:** canceling the order refunds the capture. If this refund fails, the order is canceled anyway, and
  reconciliation reports `canceled-order-not-refunded`.
- **Manual capture:** the provider voids the authorization at PayPal. If that fails, the alert
  [`void-failed`](alerts.md#soon) follows at once. The order is canceled, and the authorization stays open. One hour
  after the cancel, reconciliation tries the void again if PayPal lists exactly one authorization and
  `PAYPAL_RECONCILIATION_AUTO_VOID` is not `false`. Otherwise it raises
  [`canceled-order-authorization-open`](alerts.md#soon).
- After a re-authorization, a cancel voids only the newest authorization. Reconciliation never voids by itself when
  there are several. Check the original authorization in PayPal.
- If PayPal has already captured, the provider refuses to cancel the payment and logs `[paypal] Cancel refused …`.
  Refund instead.
- Do not cancel an order with a payment link only to get rid of the payment-link payment. The cancel also refunds the
  main payment. Use [abandon the payment-link payment](#payment-links) instead.

## Edit lock

This concerns PayPal payments that are only authorized (manual capture). If you confirm a change on such an order,
Medusa would void the authorization. So the plugin rejects these actions with 400 while a PayPal payment of the order is
neither captured nor canceled:

- Confirm an order edit; request and confirm a draft order edit.
- Request a claim, exchange or return; confirm receipt of a return.

Message: `The PayPal payment of order <id> is only authorized; capture it first …`. Capture first, then confirm.

## Workflow routes and payment collections

Medusa's routes `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success` and `…/steps/failure` run a
workflow by its ID, past the checks and locks of the dedicated routes. The plugin refuses them with 400 for these IDs
(the list is `authorized-payment-lock.ts`; all IDs and texts:
[Effects on the rest of the shop](setup.md#effects-on-the-rest-of-the-shop)):

- Workflows that open, change or remove a payment collection, or delete payment sessions: the order change workflows
  (`confirm-order-edit-request`, `confirm-claim-request`, `confirm-exchange-request`, `confirm-return-request`,
  `confirm-return-receive`, `confirm-draft-order-edit`, `request-draft-order-edit`), `create-order-payment-collection`,
  `create-or-update-order-payment-collection`, `cancel-payment-collection`, `create-payment-sessions`,
  `delete-payment-sessions` and `delete-order-payment-collectionworkflow`.
- Workflows that change a cart: the ones that delete its payment sessions (`update-cart`, `add-to-cart` and others) and
  the ones that change its total without refreshing the collection (credit lines, shipping methods, tax lines, promotion
  adjustments). With money at PayPal, a cart change through the run route would skip the held-payment check of the store
  routes.
- Medusa's generic link workflows `create-link`, `update-link`, `dismiss-link` and `batch-links`, for any link: the
  check sees only the ID. To write a link that has nothing to do with payments, run it from your own API route or from a
  workflow under your own ID ([setup](setup.md#effects-on-the-rest-of-the-shop)).
- Workflows that capture or refund PayPal money: `capture-payment-workflow`, `refund-payment-workflow`,
  `refund-payments-workflow`, `refund-captured-payments-workflow`, `refund-payment-and-recreate-payment-session`,
  `process-payment-workflow`, `mark-payment-collection-as-paid` and `refund-payment-of-canceled-order`. Use
  `POST /admin/payments/:id/capture`, `POST /admin/payments/:id/refund` or
  `POST /admin/payment-collections/:id/mark-as-paid` instead.
- The four workflows of the payment link: use the routes of the payment link.

`POST /admin/payment-collections` is refused with 400 as well
(`POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment`;
[all texts](reference.md#error-messages)): create the open amount by confirming an order edit, or use the
[payment link](#payment-links).

`cancel-order` stays runnable on purpose: the admin cancel route runs the same workflow with the same effect on the
money ([Cancel](#cancel)). `create-cart` stays runnable too; a new cart has no payment session.

`DELETE /admin/payment-collections/:id` waits for a running completion of the collection and answers 400
`paypal_payment_held` while PayPal holds money for a session of the collection that started a charge. Otherwise the
money would stay at PayPal without an order.

## Payment links

If a confirmed order edit raises the order total, Medusa creates an open payment collection. The "open payment" widget
in the order's side column then shows the open amount.

- **Create:** click "Create and copy payment link" in the widget, not Medusa's own "Copy payment link for …" button. The
  link lands in the clipboard and in the widget. The payment link mail goes to the order's email address, if an
  [email provider](setup.md#email) is set up. Without an address there is no mail and no message.
- **Draft orders** get no payment link (404 `Order <id> has no open payment collection`). Convert the draft order first.
- **Create again** returns the same link. A new mail goes out only if the open amount changed or the first mail failed.
  There is no "send mail again" function.
- **If creating fails,** the widget shows a short error with the backend's reason (English), for example
  `STOREFRONT_URL must be an absolute http(s) URL`.
- **Another provider's payment on the open collection:**
  - Not paid yet (`pending`, `requires_more`): creating the link deletes that session first; its provider cancels it. If
    the provider cannot, the answer is 409 `The open payment session of <provider> could not be canceled …` and nothing
    changes; try again later.
  - Paid or possibly paid (`pending_authorization`, for example a bank transfer under way, `authorized`, `captured`):
    409 `The open payment already has a payment session of <provider> (status <status>) …`, nothing changes; otherwise
    the buyer could pay twice. Let that payment finish or fail first.
- **The customer sees** order number, items, open amount and status. They see no address and no email. Without a token
  or with a wrong one, the backend answers 404.
- **The token** does not expire. Once the collection is paid or marked as paid, the page shows it as paid. Once the
  collection is canceled, also by abandoning, the link leads to "not found". There is no other way to revoke it.
- **After payment** the amount is captured in auto-capture mode. In manual-capture mode it is authorized: capture it in
  the admin; until then the edit lock applies.
- **Partially paid** (`partially_paid`): Medusa shows the collection as partly authorized or captured, so with less than
  its amount. The link always pays the full open amount and accepts no payment in this state. Check the collection in
  the admin and settle the rest outside the plugin.
- **Lower total** after an edit: a normal partial refund on the payment.
- If the customer does not pay:
  [Customer does not pay the payment link](troubleshooting.md#customer-does-not-pay-the-payment-link).

**Abandon the payment-link payment.** Sometimes Medusa shows the payment-link payment as authorized, but PayPal no
longer holds the authorization: voided, denied or expired. This blocks the order.

- The widget then shows that the payment-link payment is stuck, with a button to abandon it.
- The button appears only if the backend has just checked at PayPal that no money is held.
- Abandoning cancels only this payment and its collection; the old link stops working. If an amount is still open and
  the order has no open collection, it creates a new one. Then create a new link.
- Nothing is captured or refunded.
- In every unclear case the backend refuses with 409, gives a reason and changes nothing. Examples: PayPal still knows a
  valid authorization, PayPal does not answer, or the authorization expired less than an hour ago. In the last case, try
  again in an hour.
- Unpaid links never show the button.

## PayPal fees

The "PayPal fees" widget shows gross, PayPal fee and net of the capture for each payment. For each refund it shows the
refunded fee with the refund ID, also for refunds recorded from PayPal. "Paid with" shows the PayPal button the buyer
clicked (`paypal`, `card`, `sepa`, …) if the storefront sent it ([Storefront](storefront.md#checkout)); it is what the
buyer's browser reported, not a confirmation by PayPal.

- A payment through a payment link is a separate payment with its own fees.
- Whether PayPal returns fees on refunds is up to PayPal. The widget shows the fee PayPal reports for each refund.
- A capture in status `PENDING` has no fee data yet.
- The widget shows no fees for disputes and reversals.

Monthly query for accounting: [Routine tasks](operations.md#routine-tasks).

## Disputes and reversals

Medusa does not record disputes and reversals. The plugin only reports them in the feed. New disputes
(`CUSTOMER.DISPUTE.CREATED`) and reversals (`PAYMENT.CAPTURE.REVERSED`) also go out by mail to `SHOP_ALERT_EMAIL`.

- Answer the case in PayPal's Resolution Center by its response date (`seller_response_due_date`). Otherwise PayPal
  closes the dispute in the buyer's favor
  ([PayPal Disputes API](https://github.com/paypal/paypal-rest-api-specifications/blob/main/openapi/customer_disputes_v1.json)).
- **Do not refund in the admin and do not cancel the order.** Both start a refund through PayPal.

## PayPal status page

Settings → PayPal shows how the plugin is connected to PayPal. The page only reads; change settings in
`medusa-config.ts` and the environment variables ([Setup](setup.md)), then restart.

| Row                 | Shows                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment         | `sandbox` or `production`.                                                                                                                                                                                  |
| Credentials         | Whether PayPal issues a token for client ID and secret right now.                                                                                                                                           |
| Webhook             | Whether PayPal knows the webhook ID, its URL, and the [required events](setup.md#webhook) it does not send. The daily check raises `webhook-events-missing` for the same gap.                               |
| Transaction Search  | Whether the PayPal app may use [Transaction Search](setup.md#transaction-search).                                                                                                                           |
| Last reconciliation | When the last hourly run started and whether it finished without error. See the limits below.                                                                                                               |
| Settings            | The provider options in effect, with defaults: `client_id`, `webhook_id`, `environment`, `auto_capture`, `retrieve_fields`, `brand_name`, `soft_descriptor`, `disable_funding`, `return_url`, `cancel_url`. |

Each check shows **OK**, **Failed** or **Unknown** in words, with the reason below it. Failed means PayPal answered with
a refusal, for example `PayPal get webhook failed: 404 INVALID_RESOURCE_ID (debug id …)`, the webhook lacks required
events, or the last reconciliation run ended with an error. Unknown means the check could not decide: PayPal did not
answer in time or answered with a server error, there was no token, or no reconciliation run is recorded. Quote the
debug ID to PayPal support.

- The client secret is never shown. The client ID is public anyway: the storefront loads PayPal with it.
- Opening the page asks PayPal for a token, the webhook and the last day of Transaction Search, within 8 seconds per
  call. The result is kept for 60 seconds; reloading within that time asks PayPal nothing and shows the time of the
  check.
- The page raises no alert. The hourly job does that.

**Limits of "Last reconciliation".** The job stores its last run for 7 days in Medusa's caching module. With the default
in-memory provider, the value lives only in the process that ran the job and is lost on restart. The page then shows
Unknown, also when the job runs in a separate worker process. Register `@medusajs/medusa/caching` with the provider
`@medusajs/medusa/caching-redis` ([Redis](setup.md#redis)) to share it between processes and keep it across restarts.
Unknown here does not mean the job failed; a failed run logs
`Scheduled job reconcile-paypal-payments failed with error: …`.
