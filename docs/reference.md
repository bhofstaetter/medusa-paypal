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
`findOrderIdOf`, `assertPayPalHoldsNoPaymentOf`, `restoreCollectionAmountOfCart`, `withCompletionOfCollectionLocked`,
`recordCartFundingSource`, `recordPayPalFundingSource`, `payPalClientOf`, `payPalSettingsOf`, `payPalWebhookIdOf`,
`deleteUnauthorizedPayPalSessionsOf`, `refundPaymentExclusively`, `REFUND_BUSY_CODE`, `executeLocked`, `executeOnce`,
`isOrderOfPaymentCanceled`, `refundPaymentOfCanceledOrderWorkflow`, `emitPayPalAlert` and the types `OrderEditTarget`
and `PaymentHolder`. The plugin's own middlewares, routes, workflows and reconciliation use them. The docs describe no
use of them by a shop.

## Admin API of the plugin

These routes need an admin login. The payment-link widget and the PayPal status page use them, and your own tools may
too. The widgets send the session cookie of the dashboard (`src/admin/lib/request-json.ts`). With `ADMIN_AUTH_TYPE=jwt`
the dashboard keeps its token in the browser's local storage and has no session: measured with Medusa 2.24.1, every
widget request answers 401 `Unauthorized` and the widget shows its load error, while the dashboard's own requests
answer 200. Medusa offers widgets no public way to send the dashboard's token: `@medusajs/admin-sdk` 2.24.1 and 2.25.0
export only `defineWidgetConfig`, `defineRouteConfig` and `defineLayoutConfig`, and `@medusajs/dashboard` exports no
client. A shop on `jwt` switches the dashboard back to session auth (the default, `ADMIN_AUTH_TYPE` unset) or calls
these routes from its own tool with its own admin login. On Medusa's refund route the plugin adds a middleware.

| Method and path                          | Input          | Response                                                                      |
| ---------------------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `POST /admin/payment-links`              | `{ order_id }` | `{ payment_link: { payment_collection_id, amount, currency_code, url } }`     |
| `GET /admin/payment-links?order_id=<id>` | –              | `{ stuck_payment: { payment_collection_id, amount, currency_code } \| null }` |
| `POST /admin/payment-links/:id/abandon`  | –              | `{ payment_collection_id }`                                                   |
| `POST /admin/payments/:id/refund`        | as in Medusa   | as in Medusa                                                                  |
| `GET /admin/paypal/status`               | –              | see [below](#get-adminpaypalstatus)                                           |

- `POST /admin/payment-links` answers 404 if there is no open collection, and 400 if `STOREFRONT_URL` is invalid. In the
  400 case nothing is stored and no mail goes out. Fix the variable, restart and call again.
- `POST /admin/payment-links/:id/abandon` answers 409 with a reason if nothing was changed.
- `POST /admin/payments/:id/refund` of a PayPal payment also works on canceled orders and blocks concurrent refunds of
  the same payment: a second refund waits up to 30 s and then answers 409 `payment_refund_busy` (on the Postgres locking
  provider after about 35 s if another process runs the first one, [Locking providers](setup.md#locking-providers)). A
  second refund is not started when the backend sees its connection close while it waits (not every abort reaches the
  backend: check the refunds before a retry). It takes no turn behind the locked jobs of reconciliation; instead at most
  2 admin refunds of PayPal payments run at once per backend process (running or waiting for the lock), a third answers
  409 `payment_refund_busy` at once with its own text ([Reconciliation load](operations.md#reconciliation-load)).
  Nothing is started in either 409 case, and a retry with the same idempotency key is safe. Refunds of other providers'
  payments stay Medusa's unchanged.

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
| `checked_at`          | When the checks ran. The answer is kept 60 seconds in Medusa's caching module; within that time the same answer comes back.                                                 |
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

## Deleting a payment session

Medusa calls the provider's `deletePayment` when it replaces or deletes a payment session (a new session for the cart, a
cart change, an abandoned payment link). The plugin's provider decides by the session's data
(`src/providers/paypal/lib/service.ts`, `deletePayment`):

| Session                                                                                                                            | What the provider does                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Never asked for money: no key `payment_requested_at` and a PayPal status `CREATED`, `SAVED`, `APPROVED` or `PAYER_ACTION_REQUIRED` | No PayPal call; the session is deleted                                                                                                                   |
| Asked for money (key `payment_requested_at` present, also the legacy value `null`) or status past approval                         | Reads the PayPal order. PayPal holds money: refuses (400, `[paypal] ALERT delete`). An open authorization only: voids it. A capture and no hold: deletes |
| PayPal answers 404 with the issue `INVALID_RESOURCE_ID` or `RESOURCE_NOT_FOUND` (`isUnknownToPayPal`)                              | The order is unknown to PayPal and holds nothing; the session is deleted                                                                                 |
| PayPal does not answer, or answers with any other error (also a 404 without these issues)                                          | Fails closed: the deletion fails with that error and the session stays                                                                                   |

Medusa deletes sessions of a cart under the cart lock, which it takes for 10 s. The provider therefore limits these
PayPal calls to 2.5 s each (`DELETE_LIMITS`, `call-budgets.ts`): the order read, the void and the check of the void take
at most 3 × 2.5 s. The rest of the 10 s belongs to Medusa's own steps, which the plugin cannot bound.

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
| `payment_requested_at`        | Payment session only: time the provider asked PayPal for the money. Once set, the key stays (0.3.0 wrote `null` after a check; the key itself counts)               |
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
| Status page, reuse of a payment link's PayPal order                             | 8 s         | 8 s                   | 2       |
| Provider: deleting a payment session; void of reconciliation                    | 2.5 s       | 2.5 s                 | 2       |
| Store cart routes: check whether PayPal holds money                             | 5 s         | 10 s                  | none    |
| Admin: PayPal check of a stuck payment-link payment, also before abandoning it  | 5 s         | 10 s                  | none    |
| Reconciliation                                                                  | 30 s        | no limit              | 2       |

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
the text.

### PayPal errors

Every refused or failed PayPal call has the form `PayPal <call> failed: <HTTP status> <PayPal issues> (debug id <id>)`,
for example `PayPal refund failed: 422 CAPTURE_FULLY_REFUNDED (debug id …)`. `<call>` is one of `authentication`,
`create order`, `get order`, `update order`, `authorize order`, `capture`, `reauthorize`, `void`, `refund`,
`get refund`, `get authorization`, `transaction search`, `get webhook`, `verify webhook signature`. Without an answer
from PayPal the status is `0` and the issue `NETWORK_ERROR` or `CALL_BUDGET_EXHAUSTED`. An answer that is not JSON gives
`INVALID_JSON_RESPONSE`, an error without a named issue `UNKNOWN`. An answer without the fields the plugin needs gives
`INVALID_RESPONSE_BODY` or, without this form, `PayPal answered in a form the plugin cannot read`. Quote the debug ID to
PayPal support. Where the plugin passes such an error on unchanged, Medusa answers 500 with this text; a refused refund
becomes a 400 (below).

### Configuration

| Text                                                                                                                | When                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `PayPal option "<name>" is required` and the other `PayPal option …` texts                                          | Start, invalid provider option ([Provider options](setup.md#provider-options))                           |
| `<name> must be empty, "true" or "false", got "<value>"`                                                            | `flagOf` with another value ([`medusa-config.ts`](setup.md#medusa-configts))                             |
| `Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found id "<id>"` or `…; found no id` | Start, PayPal provider entry with another `id` or none ([Rules for the entry](setup.md#medusa-configts)) |
| `PayPal does not support currency "<code>"`                                                                         | Payment session in an unsupported currency ([currencies](setup.md#supported-currencies))                 |
| `STOREFRONT_URL must be an absolute http(s) URL`                                                                    | `POST /admin/payment-links`, 400                                                                         |

### Store API

| Text                                                                                                               | When                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `PayPal already holds a payment for this cart. …`                                                                  | 400, `code: 'paypal_payment_held'` ([PayPal holds money](storefront.md#paypal-holds-money)) |
| `PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed`           | 500, cart change without a PayPal provider entry                                            |
| `PayPal payment session <id> (<amount> <currency>) does not match the cart total (…); start a new payment`         | 400, cart completion                                                                        |
| `PayPal payment session <id>: the shipping address changed after PayPal approval; start a new payment`             | 400, cart completion                                                                        |
| `PayPal order <id> does not match the payment session, refusing to authorize`                                      | Completion; the PayPal order's amount, currency or `custom_id` differ from the session      |
| `PayPal order <id> holds capture <id> (<status>); this payment cannot be replaced while PayPal holds the money; …` | 400 `payment_session_already_paid` ([PayPal holds money](storefront.md#paypal-holds-money)) |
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

| Text                                                                                                                                                          | When                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Order <id> has no open payment collection`                                                                                                                   | 404, `POST /admin/payment-links`                                                                                                                       |
| `The open payment session of <provider> could not be canceled at that provider, so no payment link was created. …`                                            | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                               |
| `The open payment already has a payment session of <provider> (status <status>) that can still take money; …`                                                 | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                               |
| `The open payment of the order changed meanwhile. Try again. Nothing was changed.`                                                                            | 409 `payment_link_conflict`, `POST /admin/payment-links`                                                                                               |
| `The payment is being processed by another request. Please try again shortly.`                                                                                | 409 `payment_link_busy`, payment link admin routes                                                                                                     |
| `This is not a payment-link payment. Nothing was changed.` and further texts ending with `Nothing was changed.`                                               | 409 `payment_link_conflict`, abandoning ([Payment links](admin.md#payment-links))                                                                      |
| `The PayPal provider is not registered`                                                                                                                       | 404, `GET /admin/paypal/status`                                                                                                                        |
| `The workflow <id> can change links or the carts, payment collections and payment sessions that PayPal payments depend on; the plugin refuses to run it here` | 400, `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success`, `…/steps/failure` (not for `cancel-order`, see [Cancel](admin.md#cancel)) |
| `POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment`             | 400, `POST /admin/payment-collections`                                                                                                                 |
| `PayPal already holds a payment for this payment collection, so it cannot be deleted. …`                                                                      | 400 `paypal_payment_held`, `DELETE /admin/payment-collections/:id`                                                                                     |
| `The workflow <id> can capture or refund a PayPal payment without the plugin's checks; use POST /admin/payments/:id/capture …`                                | 400, `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success`, `…/steps/failure`                                                         |
| `The PayPal payment of order <id> is only authorized; capture it first …`                                                                                     | 400, order changes ([Edit lock](admin.md#edit-lock))                                                                                                   |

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

| Text                                                                                                    | When                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PayPal payments can only be captured in full: <open> is open, <amount> was requested; …`               | 400, capture of a smaller amount ([Capture](admin.md#capture))                                                      |
| `Payment <id> not found`                                                                                | 404, capture of an unknown payment                                                                                  |
| `PayPal order <id> has no capturable authorization: <reason>`                                           | Capture; the reason names a voided, denied, `PENDING` or missing authorization                                      |
| `PayPal authorization <id> expired or voided, the payment can no longer be captured; …`                 | Capture after the authorization expired                                                                             |
| `PayPal reauthorization of <id> returned status <status>, the payment cannot be captured`               | Capture of an authorization older than 3 days                                                                       |
| `PayPal capture <id> is still pending at PayPal; …`                                                     | Capture, PayPal answered `PENDING`                                                                                  |
| `PayPal capture <id> was declined (status <status>)`                                                    | Capture, PayPal declined                                                                                            |
| `PayPal order <id> returned no payment`                                                                 | Completion; PayPal's answer holds neither capture nor authorization                                                 |
| `PayPal refund needs an idempotency key`                                                                | Refund without key                                                                                                  |
| `Another refund of payment <id> is still running, this refund was not started; …`                       | 409 `payment_refund_busy`, same payment busy: check its refunds first, then retry ([Refund](admin.md#refund))       |
| `2 refunds of PayPal payments are already running or waiting in this server process, this refund was …` | 409 `payment_refund_busy`, cap reached: retry in a few seconds ([Refund](admin.md#refund)); nothing started in both |
| `PayPal refund failed: 422 <reason> …; PayPal refunded nothing of <amount> <currency>`                  | 400, PayPal refused the refund                                                                                      |
| `PayPal refund <id> of capture <id> ended with status <status>`                                         | PayPal answered `FAILED` or `CANCELLED`                                                                             |
| `PayPal holds refund <id> that Medusa has not booked; …`                                                | 400, refund while an unrecorded PayPal refund exists                                                                |
| `PayPal holds refund <id> of another Medusa refund that Medusa has not booked yet; …`                   | 400, the same for a Medusa refund that PayPal made but Medusa did not book                                          |
| `PayPal refunds <ids> exceed refunds <ids> that Medusa booked and that failed at PayPal; …`             | 400, the same after failed refunds                                                                                  |
| `PayPal refund <id> of this Medusa refund is already booked in Medusa under idempotency key …`          | 400, retry of a refund that was recorded by hand                                                                    |
| `PayPal refund <id> cannot be recorded in Medusa: <reason>`                                             | 400, [recording by hand](troubleshooting.md#record-a-refund-by-hand-for-developers) refused                         |
| `PayPal order <id> has capture <id> (<status>), cancel refused; refund it instead`                      | Cancel of a captured payment                                                                                        |
| `PayPal payment data is missing "<field>"`, `PayPal payment data has invalid "intent"`                  | Payment data without the plugin's keys                                                                              |

The reasons for recording by hand are: `it does not belong to capture <id>`,
`its status is <status>, only COMPLETED refunds are recorded`, `Medusa already booked it`,
`it replaces refunds <ids> that Medusa booked and that failed at PayPal` and `amount <value> <currency> differs from …`.

## Remaining Medusa internals

The plugin depends on these parts of Medusa that have no public way to do the same. The IDs are those of the analysis
behind this list; rows the analysis gave no ID carry a short name instead. A guard test goes red when an installed
Medusa changes the detail; "none" means no test pins it. Tests in `src/__tests__/medusa-internals.test.ts` are called
"unit guard", tests in `integration-tests/medusa-internals.test.ts` "integration guard".

| ID                     | What the plugin relies on, and why there is no public way                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Guard test                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1, D3                 | The provider writes the payment mark `payment_requested_at` (D3) before the money request and lists sessions through `paymentSessionService` of the payment module's container. Medusa saves a provider's data only after the call returns, `processPayment` throws for a deleted session, and the payment module's session service is registered only inside that module.                                                                                                                                           | integration guard "hands the providers a module container with the session service, which lists and updates as the provider calls it"                                                                                                                                                                                                                             |
| F4                     | A deleted session is remembered in the provider instance (a singleton) so that its webhook is ignored; the provider cannot ask the payment module whether a session exists (as under C1).                                                                                                                                                                                                                                                                                                                            | same integration guard; behavior in `service.webhook-deleted-session.test.ts`                                                                                                                                                                                                                                                                                     |
| C4                     | The provider takes `event_bus` and `logger` from the payment module's container to emit alerts.                                                                                                                                                                                                                                                                                                                                                                                                                      | same integration guard                                                                                                                                                                                                                                                                                                                                            |
| R4                     | The funding source (Pay Later, card, PayPal) comes from the storefront, as `paypal_funding_source` in the body of the complete route. PayPal does not tell Pay Later apart in `payment_source` (Pay Later, wallet bank and wallet card all come back as `paypal`; recorded in the sandbox), and Medusa's complete route has no body validator or `additional_data`.                                                                                                                                                  | none against Medusa; `funding-source.test.ts`                                                                                                                                                                                                                                                                                                                     |
| L2                     | `completeCartWorkflow` and `processPaymentWorkflow` lock the bare cart id (120 s, no hook around it); the plugin takes the same key to exclude them. Medusa's payment session route takes no lock of its own for the collection of a cart; `createPaymentSessionsWorkflow` locks the cart id for 10 s from core-flows 2.24.1 on (hence the peer version). Without that lock a new session could delete the old one while PayPal captures it.                                                                         | unit guards "locks the cart id in complete-cart and process-payment for 120 s (completion-lock.ts, call-budgets.ts)", "locks the cart id for 10 s in create-payment-sessions while it deletes the old sessions (middlewares.ts, call-budgets.ts)"                                                                                                                 |
| W1                     | The hook `completeCartWorkflow.hooks.validate` checks amount and address before the charge. One handler per hook is allowed, so the plugin keeps its own list for shops.                                                                                                                                                                                                                                                                                                                                             | unit guards "declares the hooks of complete-cart; the plugin takes validate", "hands the validate hook the cart …", "allows one handler per hook …"                                                                                                                                                                                                               |
| W8                     | The workflows use `when` with a name; the unnamed form gives random (2.24.1) or position-dependent (2.25.0) step names.                                                                                                                                                                                                                                                                                                                                                                                              | none; the typecheck                                                                                                                                                                                                                                                                                                                                               |
| F5                     | The 120 s lifetime of Medusa's completion lock and the default of 3 webhook runs (`webhook_retries`) bound the plugin's call budgets.                                                                                                                                                                                                                                                                                                                                                                                | unit guard "runs a failing webhook 3 times in total unless the shop sets webhook_retries; one request ends inside the 120 s lock (call-budgets.ts)"                                                                                                                                                                                                               |
| R2, F3, W2             | The lists of admin and store routes that change payments, and of workflow IDs, are knowledge of Medusa's routes: its workflows have no hooks for order changes. Medusa defines the IDs `cancel-payment-collection` and `refund-captured-payments-workflow` but does not export them from `@medusajs/medusa/core-flows`, so the plugin keeps these two as strings.                                                                                                                                                    | unit guards "serves every middleware matcher of the plugin, for its methods, with the same parameter names", "keeps the ids of the workflows the plugin locks" (of the two strings it checks only `cancel-payment-collection`); `locked-workflows.test.ts` finds `refund-captured-payments-workflow` inside cancel-order                                          |
| R5                     | The plugin refuses a partial capture on Medusa's route `POST /admin/payments/:id/capture` by reading its optional `amount` body, and refuses the capture, refund and process-payment workflows on the workflow run route. Medusa's `capturePaymentWorkflow` has no hook.                                                                                                                                                                                                                                             | unit guard "serves every middleware matcher of the plugin, for its methods, with the same parameter names"; `full-capture-only.test.ts`, `locked-workflows.test.ts`                                                                                                                                                                                               |
| R3                     | The plugin rewrites the body of `POST /store/payment-collections/:id/payment-sessions` and `POST /admin/payment-collections/:id/payment-sessions`, so that the session data carries the cart's lines, totals and shipping address as the server reads them. Medusa's store route reads `req.body` and its admin route `req.validatedBody`, so the plugin replaces both; `createPaymentSessionsWorkflow` has no hook to change the data.                                                                              | none against Medusa; a store session without the cart details fails the address check on completion, so integration "keeps the cart open while the buyer has not approved, and completes it after approval" in `checkout.cart.test.ts` goes red. Nothing pins the admin route                                                                                     |
| D5, R1(b)              | The payment-link token is stored in `payment_collection.metadata` and removed from store responses by wrapping `res.json`; a key that needed no storage would need a new option.                                                                                                                                                                                                                                                                                                                                     | unit guard "hides the payment-link token on every store route whose fields reach a payment collection (middlewares.ts)"; integration "hides a payment-link token on the collection of a cart from store cart responses" in `payment-link.collection.test.ts`                                                                                                      |
| R6                     | Medusa's validators run before the plugin's middlewares, so `req.validatedBody` exists; Medusa sorts the routes, the plugin cannot order them.                                                                                                                                                                                                                                                                                                                                                                       | unit guard "validates the refund body with the keys the refund of a canceled order passes on (middlewares.ts)"; `refund-middleware.test.ts`                                                                                                                                                                                                                       |
| R7                     | The token travels in a header or body because Medusa's request log writes the query.                                                                                                                                                                                                                                                                                                                                                                                                                                 | none                                                                                                                                                                                                                                                                                                                                                              |
| D1                     | `initiatePayment` receives the session id only as `data.session_id`; `context.session_id` exists from 2.25.0 and only for authorize.                                                                                                                                                                                                                                                                                                                                                                                 | none; `service.session.initiate.test.ts`                                                                                                                                                                                                                                                                                                                          |
| D2                     | The Medusa payment id reaches `cancelPayment` only as `context.idempotency_key`; a failed creation passes none. Without an id `cancelPayment` leaves the authorization open for the retry or the webhook.                                                                                                                                                                                                                                                                                                            | unit guard "cancels a payment with its id as idempotency_key, and the failed creation of one without a key"                                                                                                                                                                                                                                                       |
| D4                     | Medusa merges the top-level keys of `payment.data` and replaces arrays and scalars, so the provider returns every key on each call.                                                                                                                                                                                                                                                                                                                                                                                  | none; `service.session.update.test.ts`                                                                                                                                                                                                                                                                                                                            |
| D6                     | Three reads of Medusa's data model. The open amount of an order for a new payment-link collection is `summary.pending_difference`, as in `createOrUpdateOrderPaymentCollectionWorkflow`. Reconciliation finds sessions by a PayPal ID with a filter into the JSON column `data` of sessions and payments, and reads which captures an order booked from its transactions with `reference` `capture`, which Medusa writes when it books a capture. No module method returns these.                                    | none against Medusa for the open amount (`abandon.test.ts`); integration "finds a session by the PayPal ids Medusa stores and selects it hourly for 6 hours after a refund" and "selects a captured session while recent, in its hour of the week and after its order is canceled" in `reconciliation.test.ts`                                                    |
| D8                     | Some payment collection statuses are strings: the admin widgets treat `not_paid` and `awaiting` as open, and the abandon of a payment link looks for `authorized`. The admin code imports only types from `@medusajs/framework`, so it cannot use the enum `PaymentCollectionStatus`; on the server the enum would do, but these two checks compare with the string.                                                                                                                                                 | unit guard "keeps the container keys and the payment session statuses"                                                                                                                                                                                                                                                                                            |
| refund in progress     | Reconciliation raises no `refund-missing-at-paypal` for 15 minutes after the last change of a refund with the status `pending`: Medusa stores the refund before it asks the provider. The time is the column `updated_at`, which `RefundDTO` does not list.                                                                                                                                                                                                                                                          | integration guard "lists status and updated_at of a refund"; `session-windows.test.ts`                                                                                                                                                                                                                                                                            |
| C3                     | The provider options are read from `configModule.modules.payment.options.providers`, so that one source holds the credentials.                                                                                                                                                                                                                                                                                                                                                                                       | unit guard "keeps the container keys and the payment session statuses"; `provider.test.ts`                                                                                                                                                                                                                                                                        |
| F1                     | The webhook route hands the event to the provider, and `processPayment` completes the cart; Medusa's route answers 400 on failure.                                                                                                                                                                                                                                                                                                                                                                                   | integration `webhooks.test.ts`                                                                                                                                                                                                                                                                                                                                    |
| F2                     | Medusa's Redis event bus runs a failed webhook again (`webhook_retries`).                                                                                                                                                                                                                                                                                                                                                                                                                                            | integration `webhook-retry.test.ts` (CI with `REDIS_URL`)                                                                                                                                                                                                                                                                                                         |
| W3                     | Refunding a canceled order is a copy of `refundPaymentWorkflow` without the credit line, built from Medusa's exported steps.                                                                                                                                                                                                                                                                                                                                                                                         | unit guard "builds refund-payment from the steps refund-payment-of-canceled-order copies, plus the credit line it leaves out"                                                                                                                                                                                                                                     |
| W5                     | The payment link runs `createPaymentSessionsWorkflow` and `processPaymentWorkflow` as steps and assumes a `pending` payment does not throw.                                                                                                                                                                                                                                                                                                                                                                          | integration `payment-link.collection.test.ts`                                                                                                                                                                                                                                                                                                                     |
| W6                     | The payment link deletes foreign sessions through `deletePaymentSessionsWorkflow`, whose validation step throws afterwards when a session stays.                                                                                                                                                                                                                                                                                                                                                                     | unit guard "deletes sessions in delete-payment-sessions with a validation step after the delete"                                                                                                                                                                                                                                                                  |
| E4                     | When a cart change deletes a PayPal session and `deletePayment` refuses, the plugin sets the collection amount back to the cart total before the answer goes out, and it refuses Medusa's cart workflows on `POST /admin/workflows-executions/:workflow_id/run`. `refreshPaymentCollectionForCartWorkflow` raises the amount in parallel with deleting the sessions, its compensation does not set the old amount back, and its only hook (`validate`) runs before both.                                             | integration "answers %s with 400 payment_session_already_paid and changes nothing when a capture lands between the held check and the deletion" and "refuses to run %s through the admin run route and leaves the cart of a lost capture answer as it was" in `checkout.held-session.test.ts`                                                                     |
| amount restore         | The restore of E4 reads the same fields and compares `payment_collection.raw_amount` with the cart's `raw_total` as `refreshPaymentCollectionForCartWorkflow` does, and waits 2 s for the cart lock like that workflow's `acquireLockStep`. Both are details inside Medusa's workflow; nothing exports them.                                                                                                                                                                                                         | none against Medusa; `held-payment-lock.restore.test.ts`                                                                                                                                                                                                                                                                                                          |
| delete refusal code    | `deletePayment` refuses a session that PayPal holds money for with the error code `PAYMENT_SESSION_ALREADY_PAID`. Medusa's `deletePaymentSessionsStep` passes on only a provider error with that code; it logs any other one and goes on, so the answer would lose the plugin's text.                                                                                                                                                                                                                                | integration "answers %s with 400 payment_session_already_paid and changes nothing when a capture lands between the held check and the deletion" in `checkout.held-session.test.ts`                                                                                                                                                                                |
| payment-link lock      | The payment-link workflows take and release their lock with their own steps, owned by the `transactionId` that Medusa hands each step of a run. Medusa's `acquireLockStep` and `releaseLockStep` skip in a sub-workflow unless `executeOnSubWorkflow` is set.                                                                                                                                                                                                                                                        | integration "lets one of two payment link requests at once take the lock of the link, the other answers busy" in `payment-link.locks.test.ts`; `acquire-lock.test.ts`                                                                                                                                                                                             |
| start check of the id  | The loader of the provider (`assertStartedWithPayPalId`) stops the start for a wrong `id` of its entry. Medusa runs the loaders of a provider at the start, but passes no id: `options` is the options object of the first entry with the same id, or the module's options if that entry has none, and `moduleOptions` the module's options. `validateOptions` gets only the options.                                                                                                                                | integration "stops for an entry %s" in `provider-registration.test.ts`; unit `src/providers/paypal/__tests__/registration.test.ts`                                                                                                                                                                                                                                |
| own provider entry     | The plugin recognizes its entry by the package path in `resolve` or by the `options` object that Medusa passed to `validateOptions` (`payPalEntryOf`): Medusa passes the object of the configuration itself, not a copy. Nothing tells a plugin which entry loaded its provider; another provider may also have `id: 'paypal'`.                                                                                                                                                                                      | integration "starts and finds PayPal, resolved by a path, behind a provider without id and one of another plugin with id paypal" in `provider-registration.test.ts`                                                                                                                                                                                               |
| lock wait in process   | The plugin waits in the process for a key that another of its jobs there holds (`heldInProcess` in `src/workflows/paypal-checkout/lib/execute-once.ts`). `execute` of Medusa's Postgres locking provider rolls back when its timeout is over, but the connection still waits for the lock; knex gives up on the rollback after 5 s (`lib/execution/transaction.js`) and puts the connection back into the pool, where a query of the holder can get it and wait for its own lock forever. Nothing cancels that wait. | integration "ends the run when a webhook was refused its session while PayPal had not answered yet" in `authorization-void.test.ts`, only with `LOCKING_POSTGRES=true`                                                                                                                                                                                            |
| E1                     | Medusa's error handler replaces the text and code of every `CONFLICT`; the plugin's own 409 codes need its own answer.                                                                                                                                                                                                                                                                                                                                                                                               | unit guard "the error handler replaces the text and code of every CONFLICT (admin route, conflict.ts)"                                                                                                                                                                                                                                                            |
| E2                     | A payment link whose completion fails with Medusa's `NOT_ALLOWED`, and whose PayPal session has the status `error`, is answered as declined. Medusa's `authorizePaymentSession` saves the session status and then throws `NOT_ALLOWED` with a text only, without a code of its own.                                                                                                                                                                                                                                  | integration "answers a payment link that PayPal declines with 422 and asks for a new payment" in `payment-link.collection.test.ts`                                                                                                                                                                                                                                |
| E5                     | The example storefront recognizes a sold-out item by Medusa's text `Not enough stock available`; the 400 has no code.                                                                                                                                                                                                                                                                                                                                                                                                | `examples/storefront/__tests__/checkout.test.ts` "is still the one the storefront matches"                                                                                                                                                                                                                                                                        |
| S1                     | The example storefront completes the cart with its own `fetch` of `/store/carts/:id/complete`, because the body carries `paypal_funding_source` (R4) and the js-sdk's `sdk.store.cart.complete` sends no body. It also reads `status` and `payment_requested_at` from the session data.                                                                                                                                                                                                                              | none against the js-sdk; `examples/storefront/__tests__/checkout.test.ts` "completes the cart when the approved PayPal order is the one of its session"                                                                                                                                                                                                           |
| A1                     | The admin widgets call the backend with `fetch` and the dashboard's session cookie, and refresh the order page with `invalidateQueries()` without a filter, because the page reads query keys that the dashboard does not export and importing its hooks would bundle a second copy of them. `@medusajs/admin-sdk` exports no client and no auth setting, so `ADMIN_AUTH_TYPE=jwt` does not work.                                                                                                                    | none against the dashboard; widget tests are mocked                                                                                                                                                                                                                                                                                                               |
| test log file          | The integration tests read Medusa's log: its logger reads `LOG_FILE` once when it loads and appends each line as JSON with `level` and `message` (`integration-tests/setup.ts`, `loggedFromNow`). No public API returns what was logged.                                                                                                                                                                                                                                                                             | integration guard "appends each logger line as JSON with level and message to the LOG_FILE set before the app booted (setup.ts, loggedFromNow)"                                                                                                                                                                                                                   |
| test console log       | The unit tests of the provider read what the plugin logs from the console (`src/providers/paypal/_testing.ts`): Medusa's logger writes each entry as one JSON line with `level` and `message` to the global `console`. They skip the line that Medusa's local event bus logs for each event, `Processing <event> which has <n> subscribers`. No public API returns what was logged.                                                                                                                                  | unit guard "the logger writes each entry as one JSON line with level and message to the global console, also the line the local event bus logs per event (providers/paypal/_testing.ts)"                                                                                                                                                                          |
| test tables: sessions  | The tests write to Medusa's table `payment_session`: `deleted-session.test.ts` deletes a row to act as another process, as `deletePaymentSession` deletes it for good; `authorization-void.test.ts`, `reconciliation.test.ts` and `stored-sessions.ts` set `created_at`, `authorize.test.ts` sets `status`. No module method sets the time or deletes a session without the provider.                                                                                                                                | integration guards "keeps a session in the table payment_session and deletes its row for good in deletePaymentSession (deleted-session.test.ts)", "reads created_at and status of a session from the table payment_session (authorization-void.test.ts, authorize.test.ts, reconciliation.test.ts, stored-sessions.ts)"                                           |
| test tables: triggers  | `payment-link-order.ts` sets triggers on deletes from `payment_session` and updates of `payment_collection`, `checkout.refunds.test.ts` one on inserts into `order_transaction`: they record the order of the writes or refuse one. No module method fails a write or reports its time.                                                                                                                                                                                                                              | integration guards "fires a row trigger when the module updates a row of payment_collection and deletes one of payment_session (payment-link-order.ts)", "books the transactions of an order in the table order_transaction (checkout.refunds.test.ts refuses bookings there)"                                                                                    |
| test tables: payments  | `authorization-void.canceled-order.test.ts`, `authorization-void.test.ts`, `reconciliation.test.ts`, `session-windows.test.ts` and `stored-sessions.ts` set `created_at`, `captured_at` or `canceled_at` in Medusa's table `payment`; the first also deletes a row. No module method sets these times without the provider or deletes a payment.                                                                                                                                                                     | integration guard "reads created_at, captured_at and canceled_at of a payment from the table payment and misses a deleted row (authorization-void.canceled-order.test.ts, authorization-void.test.ts, reconciliation.test.ts, session-windows.test.ts, stored-sessions.ts)"                                                                                       |
| test tables: captures  | `reconciliation.test.ts` and `stored-sessions.ts` set `created_at` in Medusa's table `capture`, `checkout.refunds.from-paypal.test.ts` sets `amount` and `raw_amount`, `authorization-void.canceled-order.test.ts` inserts a row. No module method does this without the provider.                                                                                                                                                                                                                                   | integration guard "reads the captures of a payment from the table capture, whose amount is stored in amount and raw_amount (authorization-void.canceled-order.test.ts, checkout.refunds.from-paypal.test.ts, reconciliation.test.ts, stored-sessions.ts)"                                                                                                         |
| test tables: others    | `stored-sessions.ts` sets `created_at` in Medusa's table `refund`. No module method sets it. `authorize.test.ts` sets `status` in Medusa's table `payment_collection`, to have a completed collection without a payment.                                                                                                                                                                                                                                                                                             | integration guards "reads created_at of a refund from the table refund (stored-sessions.ts)", "reads the status of a collection from the table payment_collection (authorize.test.ts)"                                                                                                                                                                            |
| test tables: orders    | `authorization-void-rows.ts`, `authorization-void.canceled-order.test.ts` and `stored-sessions.ts` set `status` or `canceled_at` in Medusa's table `order`, and `reconciliation.test.ts` sets `reference` in `order_transaction`. Medusa's cancel workflow would cancel the payment as well; no module method sets the time.                                                                                                                                                                                         | integration guards "reads status and canceled_at of an order from the table order (authorization-void-rows.ts, authorization-void.canceled-order.test.ts, stored-sessions.ts)", "reads the reference of a transaction from the table order_transaction, where reference_id is the capture (reconciliation.test.ts)"                                               |
| test lock wait         | `checkout.lost-capture.test.ts` ends its capture after 1.5 s, because Medusa's `createPaymentSessionsWorkflow` waits only 5 s for the cart lock before it refuses the new session. The wait is fixed inside the workflow; nothing exports it.                                                                                                                                                                                                                                                                        | unit guard "locks the cart id for 10 s in create-payment-sessions while it deletes the old sessions (middlewares.ts, call-budgets.ts)"                                                                                                                                                                                                                            |
| test event error       | `webhook-retry.test.ts` waits for the error that Medusa's local event bus logs when a subscriber throws, and recognizes it by the event name in the text `An error occurred while processing <event>:`. The bus only logs the error; no public API reports it.                                                                                                                                                                                                                                                       | integration guard "logs the name of an event whose subscriber throws in the local event bus (webhook-retry.test.ts)"                                                                                                                                                                                                                                              |
| test lock timeout text | The log tests of reconciliation expect the text `Timed-out acquiring lock.`, which `execute` of Medusa's in-memory locking provider throws, and the tests of the completion lock, the funding source and the held payment expect `Failed to acquire lock for key "<key>"`, which its `acquire` throws. Both are a plain `Error` without a code. The plugin itself reads no text of a locking provider; it only logs it or passes the error on.                                                                       | unit guards "the in-memory locking provider words a lock it did not get in time as the log tests expect (reconcile.test.ts, webhook-trigger.test.ts)", "the in-memory locking provider words a lock that is taken as the log tests expect (completion-lock.test.ts, funding-source.test.ts, held-payment-lock.assert.test.ts, held-payment-lock.restore.test.ts)" |
| test refund text       | A log test of reconciliation expects the text `You are not allowed to refund more than the captured amount`, which `refundPaymentWorkflow` throws as `INVALID_DATA` without a code of its own. The plugin only logs it.                                                                                                                                                                                                                                                                                              | unit guard "refund-payment words a refund above the captured amount as the log test expects (checkout.refunds.from-paypal.test.ts)"                                                                                                                                                                                                                               |
| test lock instances    | The tests load Medusa's locking and caching modules with `MedusaModule.bootstrap` and a different option each time, so that each test has its own locks and cache. Medusa caches a loaded module by the hash of its key, path and declaration; no public option asks for a new instance.                                                                                                                                                                                                                             | unit guard "MedusaModule.bootstrap makes one instance per declaration, so each test has its own locks (medusa-modules.ts)"                                                                                                                                                                                                                                        |
| test advisory locks    | `lock-holders.ts` reads the locks that `execute` of Medusa's Postgres locking provider holds from `pg_locks`: the provider takes an advisory lock for the time of the job. `acquire` stores a row in a table instead and does not see it. No method of the locking module lists the held locks.                                                                                                                                                                                                                      | integration guard "Medusa's Postgres locking provider holds an advisory lock while it executes a job (lock-holders.ts)"                                                                                                                                                                                                                                           |
| scheduled job id       | The integration tests run the reconciliation job through the workflow engine under the ID `job-reconcile-paypal-payments`. Medusa's job loader registers each scheduled job as the workflow `job-<config.name>`, and there is no public way to run a job on demand.                                                                                                                                                                                                                                                  | integration guard "registers a scheduled job as the workflow job-<config.name>, which the workflow engine runs"                                                                                                                                                                                                                                                   |
| X1                     | `@bhofstaetter/medusa-paypal/paypal-checkout` exports helpers that rest on the internals above, such as `withCompletionOfCollectionLocked` and `assertPayPalHoldsNoPaymentOf` (both lock the bare cart id, L2). When Medusa changes such a detail, the helper's signature or behavior can change; the release notes name these changes.                                                                                                                                                                              | none                                                                                                                                                                                                                                                                                                                                                              |

Known limits that no test of Medusa can remove:

- **Postgres locking provider.** A process that crashes between `acquire` and `release` leaves a row that never expires
  for another owner ([Locking providers](setup.md#locking-providers)).
- **Foreign merchant.** Measured with both sandbox credential sets of the tests: they are one app of one merchant (same
  client ID, same `payee.merchant_id`). Its own order answers 200, an unknown ID 404 `INVALID_RESOURCE_ID`. What another
  app or merchant answers is not measured; another merchant needs a second sandbox merchant account. What a switch does
  to open payments: [Switching to another PayPal account](operations.md#switching-to-another-paypal-account).
- **Long parent step.** Medusa's cart lock for a new payment session lasts 10 s. If a step of Medusa's own parent
  workflow runs longer, the lock can end while `deletePayment` runs; measured window about 600 ms. The plugin bounds its
  own PayPal calls to 2.5 s each ([Deleting a payment session](#deleting-a-payment-session)) but cannot extend Medusa's
  lock. A completion of the cart in that window can charge the session that is being deleted: PayPal then holds money
  for a deleted session and no order exists. Its webhook raises `money-for-deleted-session` (only while the process
  remembers the deletion, not after a restart); Transaction Search reports `capture-without-session` (up to 4 hours) or
  `authorization-without-session`. Act as the [alert](alerts.md#alert-kinds) says. A charge that starts after the
  session row is gone fails before PayPal is asked.
- **Admin configuration.** Removing PayPal from a cart's region, or deleting its shipping option or a variant in it,
  after a capture whose answer was lost leaves PayPal's money without an order until reconciliation reports
  `capture-without-order`. Restoring a region's PayPal provider and resending `PAYMENT.CAPTURE.COMPLETED` places the
  order; a deleted shipping option or variant cannot be restored, so refund in PayPal:
  [Changing regions, shipping options and variants](operations.md#changing-regions-shipping-options-and-variants).
- **Crash during a payment link on a cart collection.** On the Postgres provider the cart lock stays until its row is
  deleted: [Stuck cart lock](setup.md#stuck-cart-lock).

## Limits

What the plugin does not do. Each point holds for this version; a search of the repository's `src/` and `storefront/`
(the sources of the package's compiled files) finds no code for it.

- **No card fields, Apple Pay or Google Pay.** PayPal offers these as separate integrations; the plugin covers checkout
  with PayPal's buttons (popup) and by redirect. Card, SEPA or Pay Later appear only as buttons PayPal itself offers in
  `PayPalPayment`.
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
