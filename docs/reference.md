# Reference

For developers who integrate or monitor the plugin: package entry points, the admin API, events, payment data, the calls
to PayPal, error messages and what the plugin does not do. Setup steps are in [Setup](setup.md), the storefront side in
[Storefront](storefront.md).

## Package entry points

| Entry point                                    | Side       | Exports                                                                                     |
| ---------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `@bhofstaetter/medusa-paypal`                  | Backend    | Nothing to import; the name goes into `plugins[].resolve`                                   |
| `@bhofstaetter/medusa-paypal/providers/paypal` | Backend    | The payment provider (default export), for the payment module's `providers[].resolve`       |
| `@bhofstaetter/medusa-paypal/env-flag`         | Backend    | `flagOf(name, raw)`: `undefined` for empty or missing, `true`, `false`, otherwise it throws |
| `@bhofstaetter/medusa-paypal/paypal-checkout`  | Backend    | `PAYPAL_PROVIDER_ID`, `addCompleteCartValidation` and further exports, see below            |
| `@bhofstaetter/medusa-paypal/admin`            | Backend    | The admin extensions: the two order widgets and the PayPal status page                      |
| `@bhofstaetter/medusa-paypal/storefront`       | Storefront | `PayPalPayment`, `PAYPAL_PAYMENT_MESSAGES_DE`, type `PayPalPaymentMessages`                 |

The docs and examples use these exports:

- `flagOf` in [`examples/backend/medusa-config.ts`](../examples/backend/medusa-config.ts)
  ([`medusa-config.ts`](setup.md#medusa-configts)).
- `addCompleteCartValidation` and its type `CompleteCartValidation`, the type of the check you pass
  ([`medusa-config.ts`](setup.md#medusa-configts), below the `addCompleteCartValidation` snippet).
- `PAYPAL_PROVIDER_ID`: the string `pp_paypal_paypal`.
- `PayPalPayment`, `PAYPAL_PAYMENT_MESSAGES_DE` and `PayPalPaymentMessages`
  ([Component `PayPalPayment`](storefront.md#component-paypalpayment)).

`@bhofstaetter/medusa-paypal/paypal-checkout` exports more: `assertPayPalCaptureIsFull`,
`assertPayPalSessionsMatchCart`, `validateCartCompletion`, `paymentSessionDataWithCartDetails`,
`paymentSessionDataWithOrderDetails`, `assertOrderPayPalPaymentIsCaptured`, `assertWorkflowIsNotLocked`,
`findOrderIdOf`, `assertPayPalHoldsNoPaymentOf`, `withCompletionOfCollectionLocked`, `recordCartFundingSource`,
`recordPayPalFundingSource`, `payPalClientOf`, `payPalSettingsOf`, `payPalWebhookIdOf`,
`deleteUnauthorizedPayPalSessionsOf`, `refundPaymentExclusively`, `isOrderOfPaymentCanceled`,
`refundPaymentOfCanceledOrderWorkflow`, `emitPayPalAlert` and the types `OrderEditTarget` and `PaymentHolder`. The
plugin's own middlewares, routes, workflows and reconciliation use them. The docs describe no use of them by a shop.

## Admin API of the plugin

These routes need an admin login. The payment-link widget and the PayPal status page use them, and your own tools may
too. The refund route replaces Medusa's route of the same path.

| Method and path                          | Input          | Response                                                                      |
| ---------------------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `POST /admin/payment-links`              | `{ order_id }` | `{ payment_link: { payment_collection_id, amount, currency_code, url } }`     |
| `GET /admin/payment-links?order_id=<id>` | –              | `{ stuck_payment: { payment_collection_id, amount, currency_code } \| null }` |
| `POST /admin/payment-links/:id/abandon`  | –              | `{ payment_collection_id }`                                                   |
| `POST /admin/payments/:id/refund`        | as in Medusa   | as in Medusa                                                                  |
| `GET /admin/paypal/status`               | –              | see [below](#get-adminpaypalstatus)                                           |

- `POST /admin/payment-links` answers 404 if there is no open collection, and 400 if `STOREFRONT_URL` is invalid. In the
  400 case the collection is already marked as a payment link and no mail goes out. Fix the variable, restart and call
  again; the link keeps its token.
- `POST /admin/payment-links/:id/abandon` answers 409 with a reason if nothing was changed.
- `POST /admin/payments/:id/refund` also works on canceled orders and blocks concurrent refunds of the same payment.

The store routes for the payment link page: [Payment link page](storefront.md#payment-link-page). The store routes the
plugin guards: [PayPal holds money](storefront.md#paypal-holds-money) and
[Effects on the rest of the shop](setup.md#effects-on-the-rest-of-the-shop).

### `GET /admin/paypal/status`

The data of the [PayPal status page](admin.md#paypal-status-page). It changes nothing and raises no alert. Without a
PayPal provider entry in `medusa-config.ts` it answers 404 `The PayPal provider is not registered`. Otherwise:

```json
{
  "checked_at": "2026-12-01T10:00:00.000Z",
  "settings": { "client_id": "…", "webhook_id": "…", "environment": "sandbox", "auto_capture": true, "…": "…" },
  "credentials": { "state": "ok" },
  "webhook": { "state": "ok", "url": "https://…/hooks/payment/paypal_paypal", "subscribed": ["…"], "missing": [] },
  "transaction_search": { "state": "failed", "reason": "PayPal transaction search failed: 403 …" },
  "last_reconciliation": { "state": "ok", "at": "2026-12-01T09:00:00.000Z" }
}
```

| Field                 | Content                                                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checked_at`          | When the checks ran. The answer is kept 60 seconds in Medusa's cache module; within that time the same answer comes back.                                                   |
| `settings`            | The options `client_id`, `webhook_id`, `environment`, `auto_capture`, `retrieve_fields`, `brand_name`, `soft_descriptor`, `disable_funding`, `return_url`, `cancel_url`.    |
| `credentials`         | A check: PayPal issues a token for client ID and secret.                                                                                                                    |
| `webhook`             | A check. On success also `url`, `subscribed` (required events the webhook sends) and `missing` (required events it does not send); with missing events `state` is `failed`. |
| `transaction_search`  | A check: one search over the last 24 hours.                                                                                                                                 |
| `last_reconciliation` | `{ state: 'ok' \| 'failed', at }` of the last hourly run, or `{ state: 'unknown', reason }` if no run is recorded.                                                          |

- `settings` never contains `client_secret`. An option that is not set is `null`, except `environment` (`sandbox`) and
  `auto_capture` (`true`).
- A check is `{ state: 'ok' }`, or `{ state: 'failed' | 'unknown', reason }`. `failed` means PayPal refused; `unknown`
  means the check could not decide, for example on a timeout, a server error at PayPal or a missing token. Without a
  token, `webhook` and `transaction_search` are `unknown` with the reason `no PayPal access token`.
- `reason` is the [PayPal error text](#paypal-errors), or `unexpected error, see the server log` for any other error.
- Each PayPal call of the check may take 8 seconds ([PayPal calls](#timeouts-and-retries)).

For an uptime check, call it with an admin token ([Tools](troubleshooting.md#tools-for-developers)) and alert on any
`state` other than `ok`. `last_reconciliation` is `unknown` with Medusa's default in-memory cache whenever the run took
place in another process or before a restart ([PayPal status page](admin.md#paypal-status-page)).

## Events

The plugin emits two events on Medusa's event bus for the shop. Its own subscribers send the feed entries and mails. A
shop can add its own subscriber, for example to open a ticket.

A third event, `paypal.reconcile-session` with `{ session_ids, paypal_ids }`, is internal: the provider emits it for the
webhooks `PAYMENT.AUTHORIZATION.VOIDED`, `PAYMENT.CAPTURE.REFUNDED` (except a completed refund made by Medusa),
`PAYMENT.CAPTURE.REVERSED`, `PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.DENIED` and `PAYMENT.REFUND.FAILED`, and the
plugin's own subscriber runs reconciliation for those payment sessions. The package exports no name or type for it.

| Event                  | Payload                               | Emitted                                                                                        |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `paypal.alert`         | `{ kind, reference, ids, amount }`    | Every time the plugin raises an alert, also when reconciliation reads an open case again       |
| `payment_link.created` | `{ order_id, payment_collection_id }` | Every time `POST /admin/payment-links` issues a link, also when it returns the same link again |

- `kind` is the [alert kind](alerts.md#alert-kinds). `reference` identifies the case, for example the payment session
  ID. `ids` holds the IDs of the case, such as `session_id` or `capture_id`. `amount` is `{ currency_code, value }`,
  `null` or missing.
- The plugin sends a feed entry and a mail once per kind and reference
  ([How alerts arrive](alerts.md#how-alerts-arrive)). That check is in its own subscriber, so your subscriber receives
  every repetition. Deduplicate by `kind` and `reference`.
- Example subscriber:

```ts
import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';

// Example: logs every alert event; replace the log call with your own handling
export default async function onPayPalAlert({
  event,
  container,
}: SubscriberArgs<{ kind: string; reference: string; ids: Record<string, string | null | undefined> }>) {
  container.resolve('logger').info(`PayPal alert ${event.data.kind} ${event.data.reference}`);
}

export const config: SubscriberConfig = { event: 'paypal.alert' };
```

## Payment data

The provider keeps these keys in the `data` of the PayPal payment session. Medusa copies them into the payment it
creates at authorization; capture and refund then update the payment's `data`. The admin API returns them with
`fields=+data`, the store API with the cart field `payment_collection.payment_sessions.data`.

| Key                           | Content                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_id`                  | The payment session ID (`payses_…`); also `custom_id` of the PayPal order                                                                                           |
| `paypal_order_id`             | ID of the PayPal order                                                                                                                                              |
| `intent`                      | `CAPTURE` (auto-capture) or `AUTHORIZE` (manual capture), fixed when the payment session is created                                                                 |
| `currency_code`, `amount`     | Currency (upper case) and amount as PayPal received them, amount as text                                                                                            |
| `status`                      | PayPal status: of the PayPal order, after a capture in the admin of the capture, `VOIDED` after a void                                                              |
| `authorization_id`            | ID of the authorization; after a re-authorization the new one; `null` without one                                                                                   |
| `capture_id`                  | ID of the capture, `null` before                                                                                                                                    |
| `payment_requested_at`        | Payment session only: time the provider asked PayPal for the money; `null` once a check found that PayPal holds nothing                                             |
| `funding_source`              | The button the buyer clicked as the storefront reported it ([Checkout](storefront.md#checkout))                                                                     |
| `disable_funding`             | The option `disable_funding`, only if set                                                                                                                           |
| `approve_url`                 | PayPal's https link for the buyer, only with `return_url` and `cancel_url` ([Checkout by redirect](storefront.md#checkout-by-redirect))                             |
| `seller_receivable_breakdown` | Gross, fee and net of the capture, as PayPal returned it ([Fees for accounting](operations.md#fees-for-accounting-for-developers))                                  |
| `seller_payable_breakdowns`   | Per PayPal refund ID, the breakdown PayPal returned for that refund                                                                                                 |
| `paypal_refund_ids`           | IDs of the PayPal refunds booked in Medusa for this payment                                                                                                         |
| `paypal_refund_booked_values` | Per PayPal refund ID, the amount booked with a key starting with `paypal-refund:<refund ID>` ([by hand](troubleshooting.md#record-a-refund-by-hand-for-developers)) |

When a PayPal payment session is created, the plugin replaces the `data` the client sent with the details of the cart,
or of the order for a payment link (items, totals, shipping address), under `paypal_checkout`. The provider builds the
PayPal order from them. `paypal_checkout` is not part of the payment's data.

**Payment collection metadata.** A payment link stores its token in `metadata.payment_link_token` of the payment
collection ([Payment link page](storefront.md#payment-link-page)). Store responses with an order never contain it.

## PayPal calls

### Hosts and endpoints

The plugin calls `https://api-m.paypal.com` (`environment: 'production'`) or `https://api-m.sandbox.paypal.com`
(`sandbox`) and no other host. An egress allowlist needs only the one for your environment.

| Call                                                    | Used for                                                |
| ------------------------------------------------------- | ------------------------------------------------------- |
| `POST /v1/oauth2/token`                                 | Access token                                            |
| `POST /v2/checkout/orders`                              | New payment session                                     |
| `PATCH /v2/checkout/orders/<id>`                        | New amount of a payment session, when Medusa updates it |
| `GET /v2/checkout/orders/<id>`                          | Reading a PayPal order                                  |
| `POST /v2/checkout/orders/<id>/capture` or `/authorize` | Cart or payment-link completion                         |
| `GET /v2/payments/authorizations/<id>`                  | Reading an authorization                                |
| `POST /v2/payments/authorizations/<id>/reauthorize`     | Capture of an authorization older than 3 days           |
| `POST /v2/payments/authorizations/<id>/capture`         | Capture in the admin                                    |
| `POST /v2/payments/authorizations/<id>/void`            | Void                                                    |
| `POST /v2/payments/captures/<id>/refund`                | Refund                                                  |
| `GET /v2/payments/refunds/<id>`                         | Recording a refund made in PayPal                       |
| `GET /v1/reporting/transactions`                        | Transaction Search                                      |
| `GET /v1/notifications/webhooks/<id>`                   | Daily webhook check, status page                        |
| `POST /v1/notifications/verify-webhook-signature`       | Signature check of every webhook                        |

### Timeouts and retries

| Where                                                                           | Per attempt | All attempts together | Retries |
| ------------------------------------------------------------------------------- | ----------- | --------------------- | ------- |
| Provider: new session, reading orders, amount change, refund, void, reauthorize | 8 s         | 8 s                   | 2       |
| Provider: authorize or capture at completion, capture in the admin              | 30 s        | 36 s                  | 2       |
| Provider: webhook (signature check, PayPal order of a deleted session)          | 30 s        | 60 s                  | 2       |
| Status page                                                                     | 8 s         | 8 s                   | 2       |
| Store cart routes: check whether PayPal holds money                             | 5 s         | 5 s                   | none    |
| Admin: PayPal check of a stuck payment-link payment, also before abandoning it  | 5 s         | 5 s                   | none    |
| Reconciliation, reuse of a payment link's PayPal order                          | 30 s        | no limit              | 2       |

- A timeout or network error counts as status `0` with `NETWORK_ERROR`. Each attempt ends at the latest when the time
  for all attempts is used up, so a PayPal that does not answer gives `0 NETWORK_ERROR`. `0 CALL_BUDGET_EXHAUSTED` comes
  only when a request would start with no time left, for example after a slow token request or before the second send
  after `401`.
- Only repeatable calls are retried: `GET`, `POST` with a `PayPal-Request-Id` (below) and the signature check. The
  amount change (`PATCH`) is not retried.
- A retry follows on status `0`, `429`, `5xx` and `409 PREVIOUS_REQUEST_IN_PROGRESS`. The wait is 0.5 s, then 1 s, or
  PayPal's `Retry-After`, at most 10 s. No retry starts if the wait plus 1 s exceeds the remaining time.
- On `401` the client fetches a new token and sends the call once more. It reuses a token until 60 seconds before it
  expires.
- A reverse proxy in front of the backend must wait longer than a completion can take, plus the time of the database
  work and of a rollback after an error. The waits and PayPal calls add up to:
  - `POST /store/carts/:id/complete`: 112 s. Up to 30 s for the cart lock in the plugin's middleware (only if the body
    has `paypal_funding_source`), up to 30 s for the cart lock of Medusa's `completeCartWorkflow`, 8 s reading the
    PayPal order, 36 s authorizing or capturing, and 8 s reading the order again after a `422`.
  - `POST /store/payment-links/:id/complete`: 90 s. Up to 30 s for the lock of the payment collection, 8 s reading the
    PayPal order, 36 s authorizing or capturing, 8 s reading the order again after a `422`, and with auto-capture 8 s
    reading the order when Medusa records the capture.

### `PayPal-Request-Id`

Calls that move money carry a `PayPal-Request-Id`, so that a repeated call does not move money twice.

| Call                       | `PayPal-Request-Id`                                  |
| -------------------------- | ---------------------------------------------------- |
| New PayPal order           | `<session_id>-create`                                |
| Completion, auto-capture   | `<session_id>-capture-order`                         |
| Completion, manual capture | `<session_id>-authorize`                             |
| Capture in the admin       | `<session_id>-capture-<authorization ID>`            |
| Re-authorization           | `<session_id>-reauthorize-<authorization ID>`        |
| Refund                     | `<session_id>-refund-<idempotency key>`              |
| Void                       | `<session_id>-void-<random UUID>`, new for each call |

PayPal's API spec shows a capture, re-authorization or refund repeated with the same `PayPal-Request-Id` answered with
the existing result
([spec](https://github.com/paypal/paypal-rest-api-specifications/blob/main/openapi/payments_payment_v2.json)). A void
gets a new ID each time. Refunds also carry `custom_id` = `medusa-refund.<key>`
([Tools](troubleshooting.md#tools-for-developers)).

## Error messages

Texts the plugin returns, as Medusa errors, to an API caller or the admin. `<…>` stands for a value, `…` for the rest of
the text. Medusa sends them as `{ "type": …, "message": … }`.

### PayPal errors

Every refused or failed PayPal call has the form `PayPal <call> failed: <HTTP status> <PayPal issues> (debug id <id>)`,
for example `PayPal refund failed: 422 CAPTURE_FULLY_REFUNDED (debug id …)`. `<call>` is one of `authentication`,
`create order`, `get order`, `update order`, `authorize order`, `capture`, `reauthorize`, `void`, `refund`,
`get refund`, `get authorization`, `transaction search`, `get webhook`, `verify webhook signature`. Without an answer
from PayPal the status is `0` and the issue `NETWORK_ERROR` or `CALL_BUDGET_EXHAUSTED`. An answer that is not JSON gives
`INVALID_JSON_RESPONSE`, an error without a named issue `UNKNOWN`. Quote the debug ID to PayPal support. Where the
plugin passes such an error on unchanged, Medusa answers 500 with this text; a refused refund becomes a 400 (below).

### Configuration

| Text                                                                                            | When                                                                                     |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `PayPal option "<name>" is required` and the other `PayPal option …` texts                      | Start, invalid provider option ([Provider options](setup.md#provider-options))           |
| `<name> must be empty, "true" or "false", got "<value>"`                                        | `flagOf` with another value ([`medusa-config.ts`](setup.md#medusa-configts))             |
| `Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found id "<id>"` | Provider entry with another `id`                                                         |
| `PayPal does not support currency "<code>"`                                                     | Payment session in an unsupported currency ([currencies](setup.md#supported-currencies)) |
| `STOREFRONT_URL must be an absolute http(s) URL`                                                | `POST /admin/payment-links`, 400                                                         |

### Store API

| Text                                                                                                               | When                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `PayPal already holds a payment for this cart. …`                                                                  | 400, `code: 'paypal_payment_held'` ([PayPal holds money](storefront.md#paypal-holds-money)) |
| `PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed`           | 500, cart change without a PayPal provider entry                                            |
| `PayPal payment session <id> (<amount> <currency>) does not match the cart total (…); start a new payment`         | 400, cart completion                                                                        |
| `PayPal payment session <id>: the shipping address changed after PayPal approval; start a new payment`             | 400, cart completion                                                                        |
| `PayPal order <id> does not match the payment session, refusing to authorize`                                      | Completion; the PayPal order's amount, currency or `custom_id` differ from the session      |
| `PayPal order <id> holds capture <id> (<status>); this payment cannot be replaced while PayPal holds the money, …` | Medusa deletes a payment session while PayPal holds money for it; also with `authorization` |
| `This payment collection belongs to a payment link; sessions are only created through the payment link`            | 400, `POST /store/payment-collections/:id/payment-sessions`                                 |
| `PayPal pays the collection of an order only through a payment link; create the link in the admin instead`         | 400, the same route, PayPal on an order's collection                                        |
| `PayPal order currency cannot be changed`                                                                          | Medusa updates a PayPal payment session to another currency                                 |
| `PayPal amount is not a positive number`                                                                           | Amount below zero or not a finite number                                                    |
| `Payment link not found`                                                                                           | 404, payment link routes ([Payment link page](storefront.md#payment-link-page))             |
| `This payment link is partially paid. Please reload the page.`                                                     | 409 `payment_link_conflict`                                                                 |
| `This payment link is not open for payment. Please reload the page.`                                               | 409 `payment_link_conflict`                                                                 |
| `PayPal has already completed the payment for this link. Please reload the page.`                                  | 409 `payment_link_conflict`                                                                 |
| `This payment link is being processed by another request. Please reload the page in a moment.`                     | 409 `payment_link_busy`                                                                     |
| `PayPal did not confirm the payment; it is not paid yet`                                                           | 400, payment link completion                                                                |
| `PayPal declined the payment; start a new payment`                                                                 | 422, payment link completion                                                                |
| `No PayPal payment was started for this payment link`                                                              | 422, payment link completion                                                                |
| `The PayPal payment does not match the open amount; start a new payment`                                           | 422, payment link completion                                                                |
| `PayPal <kind> id has an invalid format`                                                                           | A stored PayPal ID has an unexpected form                                                   |

### Admin API

| Text                                                                                                                                                   | When                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Order <id> has no open payment collection`                                                                                                            | 404, `POST /admin/payment-links`                                                                                                                                                             |
| `The open payment session of <provider> could not be canceled at that provider, so no payment link was created. …`                                     | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                                                                     |
| `The open payment already has a payment session of <provider> (status <status>) that can still take money; …`                                          | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                                                                     |
| `The open payment of the order changed meanwhile. Try again. Nothing was changed.`                                                                     | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                                                                     |
| `The payment is being processed by another request. Please try again shortly.`                                                                         | 409 `payment_link_busy`, payment link admin routes                                                                                                                                           |
| `This is not a payment-link payment. Nothing was changed.` and further texts ending with `Nothing was changed.`                                        | 409 `payment_link_conflict`, abandoning ([Payment links](admin.md#payment-links))                                                                                                            |
| `The PayPal provider is not registered`                                                                                                                | 404, `GET /admin/paypal/status`                                                                                                                                                              |
| `The workflow <id> can cancel a PayPal authorization, delete a payment session or open or remove a payment collection outside the payment link; use …` | 400, `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success`, `…/steps/failure` (not for `cancel-order`, see [Cancel](admin.md#cancel)) and `POST /admin/payment-collections` |
| `PayPal already holds a payment for this payment collection, so it cannot be deleted. …`                                                               | 400 `paypal_payment_held`, `DELETE /admin/payment-collections/:id`                                                                                                                           |
| `The workflow <id> can capture or refund a PayPal payment without the plugin's checks; use POST /admin/payments/:id/capture …`                         | 400, `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success`, `…/steps/failure`                                                                                               |
| `The PayPal payment of order <id> is only authorized; capture it first …`                                                                              | 400, order changes ([Edit lock](admin.md#edit-lock))                                                                                                                                         |

The abandon texts are: `This is not a payment-link payment.`,
`This payment also belongs to the checkout of a cart, not only to a payment link.`, `The order is canceled.`,
`The payment of the link is not stuck: it is not recorded as authorized.`,
`The link does not have exactly one payment.`, `The payment has already been captured.`,
`The payment is not from PayPal.`, `No PayPal order is stored for the payment.`,
`PayPal is not set up, the payment cannot be checked.`, `PayPal no longer knows the order of the payment.`,
`PayPal did not answer the check. Please try again later.`, `The open amount of the order cannot be read.`,
`The payment could not be canceled (<error>).`, and the PayPal states
`PayPal has captured money for this payment or started a capture …`,
`PayPal lists no authorization for this payment; the state is ambiguous.`,
`The authorization has expired, but because of possible clock skew it counts as dead only one hour after expiry; …`,
`The authorization has already been (partially) captured at PayPal.`,
`The authorization is still valid at PayPal (status <status>) and can still be captured. …`,
`The status of the authorization at PayPal (<status>) is unclear.`

### Capture, refund and cancel in the admin

| Text                                                                                           | When                                                                                        |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `PayPal payments can only be captured in full: <open> is open, <amount> was requested; …`      | 400, capture of a smaller amount ([Capture](admin.md#capture))                              |
| `Payment <id> not found`                                                                       | 404, capture of an unknown payment                                                          |
| `PayPal order <id> has no capturable authorization: <reason>`                                  | Capture; the reason names a voided, denied, `PENDING` or missing authorization              |
| `PayPal authorization <id> expired or voided, the payment can no longer be captured; …`        | Capture after the authorization expired                                                     |
| `PayPal reauthorization of <id> returned status <status>, the payment cannot be captured`      | Capture of an authorization older than 3 days                                               |
| `PayPal capture <id> is still pending at PayPal; …`                                            | Capture, PayPal answered `PENDING`                                                          |
| `PayPal capture <id> was declined (status <status>)`                                           | Capture, PayPal declined                                                                    |
| `PayPal order <id> returned no payment`                                                        | Completion; PayPal's answer holds neither capture nor authorization                         |
| `PayPal refund needs an idempotency key`                                                       | Refund without key                                                                          |
| `Another refund of payment <id> is still running, this refund was not started; …`              | 409 `payment_refund_busy`, refund while another runs ([Refund](admin.md#refund))            |
| `PayPal refund failed: 422 <reason> …; PayPal refunded nothing of <amount> <currency>`         | 400, PayPal refused the refund                                                              |
| `PayPal refund <id> of capture <id> ended with status <status>`                                | PayPal answered `FAILED` or `CANCELLED`                                                     |
| `PayPal holds refund <id> that Medusa has not booked; …`                                       | 400, refund while an unrecorded PayPal refund exists                                        |
| `PayPal holds refund <id> of another Medusa refund that Medusa has not booked yet; …`          | 400, the same for a Medusa refund that PayPal made but Medusa did not book                  |
| `PayPal refunds <ids> exceed refunds <ids> that Medusa booked and that failed at PayPal; …`    | 400, the same after failed refunds                                                          |
| `PayPal refund <id> of this Medusa refund is already booked in Medusa under idempotency key …` | 400, retry of a refund that was recorded by hand                                            |
| `PayPal refund <id> cannot be recorded in Medusa: <reason>`                                    | 400, [recording by hand](troubleshooting.md#record-a-refund-by-hand-for-developers) refused |
| `PayPal order <id> has capture <id> (<status>), cancel refused; refund it instead`             | Cancel of a captured payment                                                                |
| `PayPal payment data is missing "<field>"`, `PayPal payment data has invalid "intent"`         | Payment data without the plugin's keys                                                      |

The reasons for recording by hand are: `it does not belong to capture <id>`,
`its status is <status>, only COMPLETED refunds are recorded`, `Medusa already booked it`,
`it replaces refunds <ids> that Medusa booked and that failed at PayPal` and `amount <value> <currency> differs from …`.

## Limits

What the plugin does not do. Each point holds for this version; a search of the repository's `src/` and `storefront/`
(the sources of the package's compiled files) finds no code for it.

- **Only PayPal's buttons and checkout by redirect**. No card fields or hosted fields of PayPal's advanced card
  processing, no Apple Pay, no Google Pay, no Fastlane. Card, SEPA or Pay Later appear only as buttons PayPal itself
  offers in `PayPalPayment`.
- **No Pay Later messages** next to prices.
- **No saved payment methods** (vault) and **no subscriptions** or billing plans.
- **Full capture only,** one capture per authorization ([Capture](admin.md#capture)). Refunds may be partial.
- **One purchase unit per PayPal order,** without `payee` or `platform_fees`: no payments for other sellers, no platform
  fees.
- **No invoice ID** in the PayPal order; the reference is `custom_id` = payment session ID.
- **No shipping callbacks** (`onShippingAddressChange`, `onShippingOptionsChange`): PayPal's page reports no change of
  address or shipping method back to the shop. The plugin sends the address with `shipping_preference`
  `SET_PROVIDED_ADDRESS`, or `NO_SHIPPING` without one
  ([What the backend checks](storefront.md#what-the-backend-checks)).
- **No upload of shipment tracking** to PayPal.
- **No App Switch** to PayPal's mobile app ([Checkout by redirect](storefront.md#checkout-by-redirect)).
- **Payment links pay with the buttons only,** not by redirect.
- **One PayPal configuration per backend process**
  ([Effects on the rest of the shop](setup.md#effects-on-the-rest-of-the-shop)), and one return and cancel URL per
  backend.
- **No polling route** for an order that a webhook creates later ([Checkout](storefront.md#checkout)).
- **No reminder or deadline** for payment links
  ([Customer does not pay the payment link](troubleshooting.md#customer-does-not-pay-the-payment-link)).
- **No recording of disputes and reversals** in Medusa ([Disputes and reversals](admin.md#disputes-and-reversals)).
- **Currencies:** only those in the [list](setup.md#supported-currencies).
