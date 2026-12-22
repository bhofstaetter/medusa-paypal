# Release notes

For everyone who updates the plugin: what changed in each version and what to do when updating. Newest version first.

## 0.4.2

### When updating from 0.4.1

- Only if several backend processes share Medusa's Postgres locking provider: set `lock_timeout` to 5 s, or change to
  the Redis provider. Otherwise requests of a process can hang while another one runs a refund or the reconciliation.
  With it, a second refund of a payment that another process refunds, and every other wait for a database lock, ends
  with an error after 5 s ([Postgres locking with several processes](setup.md#postgres-locking-with-several-processes)).
- Separate servers and workers (`MEDUSA_WORKER_MODE`) against one Redis are now tested; webhooks, alerts and the
  reconciliation need a running worker ([Redis](setup.md#redis)).

### Fixed

- The order widgets and the PayPal status page now also work with `ADMIN_AUTH_TYPE=jwt` and in an admin hosted on
  another origin than the backend; before, they showed their load error there. Build the admin again after the update
  ([Admin API of the plugin](reference.md#admin-api-of-the-plugin)).

## 0.4.1

### When updating from 0.4.0

- If your PayPal provider entry has no `id` or another one than `paypal`, the backend no longer starts and names the
  cause; if `resolve` is the provider itself instead of its path, the error comes at the first use. Set `id: 'paypal'`,
  enable `pp_paypal_paypal` in your regions and set the [webhook URL](setup.md#webhook). Settle open payments first:
  Medusa finds no provider for payments under the old provider ID any more
  ([Rules for the entry](setup.md#medusa-configts)).

### Fixed

- A provider of another plugin without `id`, or with `id: 'paypal'`, in `medusa-config.ts` no longer keeps the plugin
  from finding its own entry; before, reconciliation, the status page and the check of a cart with a paid session
  stopped working, or used the options of the other provider.
- With Medusa's Postgres locking provider, a reconciliation of a session no longer hangs until the restart when a
  webhook asks for the same session and the reconciliation still runs about 6 s later, for example because PayPal
  answers slowly. A second refund of the same payment no longer waits in the database either: it now answers 409
  `payment_refund_busy` after 30 s instead of about 35 s ([Locking providers](setup.md#locking-providers)).
- The hourly run raises `refund-missing-at-paypal` for a refund made in Medusa in the last 6 hours; before, it left out
  the refunds of such a payment, so the alert came only when a later run read the session for another reason
  ([Alerts](alerts.md)).
- `refund-missing-at-paypal` is no longer raised while Medusa still waits for PayPal's answer to the refund, for up to
  15 minutes ([Alerts](alerts.md)).

## 0.4.0

### When updating from 0.3

- Use Medusa 2.24.1 or later; the peer range is now `>=2.24.1`, tested with 2.24.1 and 2.25.0
  ([Compatibility](../README.md#compatibility)). From 2.24.1 on Medusa takes the cart lock itself in
  `createPaymentSessionsWorkflow`, and the plugin relies on it for a payment collection with a cart; the plugin no
  longer holds that lock, so a payment session request no longer fails with `Failed to acquire lock for key "cart_…"`.
  With a Medusa below 2.24.1 (2.23.x, 2.24.0), stay on 0.3.
- If you registered `@medusajs/medusa/cache-redis` on the advice of 0.3, register `@medusajs/medusa/caching` with the
  provider `@medusajs/medusa/caching-redis` instead; the status page now reads Medusa's caching module
  ([Redis](setup.md#redis)).
- If your shop has links that 0.3 created for draft orders: 0.4 answers 404 on their link page, so they can no longer be
  paid after the update. Let them be paid before you update, or convert the draft order
  ([Effects on the rest of the shop](setup.md#effects-on-the-rest-of-the-shop)).
- Rolling deploy: an old (0.3) and a new instance lock a payment collection under different keys (0.3: the collection
  id; now the cart id, or `paypal:payment-collection:<id>` without cart), so while both run, their payment link requests
  for the same collection do not exclude each other.
- Install `@paypal/react-paypal-js` 11 in the storefront: `pnpm add @paypal/react-paypal-js@^11.0.0`. Version 10 no
  longer works with `PayPalPayment`, which now imports PayPal's JS SDK v5 components from
  `@paypal/react-paypal-js/sdk-v5`. If your own storefront code imports `PayPalScriptProvider` or `PayPalButtons` from
  the package root, import them from `@paypal/react-paypal-js/sdk-v5` too: in version 11 the root is ESM-only and
  exports PayPal's SDK v6 API.
- If your code reads the answer to a refund that is refused because another refund of the payment is still running: it
  is now 409 with code `payment_refund_busy` and the plugin's text, no longer Medusa's general conflict text
  ([Refund](admin.md#refund)).
- To use checkout by redirect, set `return_url` and `cancel_url` and add the redirect button and return page
  ([Checkout by redirect](storefront.md#checkout-by-redirect)).
- A refund on a canceled order, through the admin or recorded by reconciliation, now fires `payment.refunded` like every
  other refund, unless the refund was already booked (a replay). A subscriber that mails the customer on it mails here
  too ([Refund](admin.md#refund)).
- If you import helpers from `@bhofstaetter/medusa-paypal/paypal-checkout`
  ([Package entry points](reference.md#package-entry-points)): `withCompletionOfCollectionLocked` takes a `locking` with
  `acquire` and `release` instead of `execute`, and locks a payment collection with a cart under the cart id and one
  without cart under `paypal:payment-collection:<id>` (before: the collection id). `refundPaymentExclusively` takes an
  optional logger as fourth argument and locks with `execute`. New exports: `executeLocked`, `executeOnce`,
  `REFUND_BUSY_CODE`.
- If your code calls `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success` or `…/steps/failure`, these
  IDs answer 400 now: workflows that change a cart (add to cart, update cart, line items, shipping methods, promotions,
  tax lines, credit lines), a payment collection or a payment session, those that capture or refund PayPal money, and
  Medusa's generic link workflows `create-link`, `update-link`, `dismiss-link` and `batch-links` for any link, even one
  between a product and a brand. Use the store and admin routes of Medusa for carts and the plugin's routes for money
  instead; write an unrelated link from your own API route or a workflow under your own ID
  ([Workflow routes](admin.md#workflow-routes-and-payment-collections)).

### New

- Checkout by redirect: provider options `return_url` and `cancel_url` send the buyer to PayPal's page and back, as an
  alternative to the buttons. The payment session's data then has `approve_url` (https only). Both URLs must be set
  together, as absolute http or https URLs written as the URL parser writes them, without user info or `#` and only with
  characters PayPal takes; the start error names every rule ([Setup](setup.md#provider-options)). The PayPal status page
  lists both. Limits: payment links keep the buttons, and there is one return and cancel URL per backend
  ([Checkout by redirect](storefront.md#checkout-by-redirect)).

### Changed

- Medusa's refund route is no longer replaced by a route of the plugin; a middleware on
  `POST /admin/payments/:id/refund` holds the same lock around Medusa's route and answers itself only for a canceled
  order.
- The status page keeps its data in Medusa's caching module (`Modules.CACHING`), registered by default from 2.24.1; it
  works without it, uncached and without the last reconciliation run ([Redis](setup.md#redis)). The Redis example now
  registers `@medusajs/medusa/caching` with `caching-redis`, not `cache-redis`.
- All locks of the plugin are taken with an owner (`acquire` and `release`) or, for keys only the plugin takes, with
  `execute`; the three locking providers and the limits of Postgres are in
  [Locking providers](setup.md#locking-providers).
- The payment mark `payment_requested_at` is never cleared any more. After a money request every cart change asks PayPal
  once under the lock, and fails closed while PayPal is down ([PayPal holds money](storefront.md#paypal-holds-money)).
- A payment session that never asked for money is deleted without a PayPal call; PayPal's 404 `INVALID_RESOURCE_ID` or
  `RESOURCE_NOT_FOUND` means "holds nothing", any other error keeps the session
  ([Deleting a payment session](reference.md#deleting-a-payment-session)).
- The reconciliation reads 2 sessions at a time, no longer 8, and the plugin runs at most 2 chains of locked jobs per
  process; webhooks wait for a turn, admin refunds take none: at most 2 run per process, a third answers 409
  `payment_refund_busy` at once ([Reconciliation load](operations.md#reconciliation-load)).

### Fixed

- The payment link routes answer 409 `payment_link_busy` while another request holds the payment link, with Medusa's
  in-memory locking as well; before, only Redis locking gave 409 and the in-memory one a 500
  ([Payment link page](storefront.md#payment-link-page)).
- A refund that waits too long for another refund of the same payment answers with the plugin's own text, which says
  what to do, instead of Medusa's general conflict text ([Refund](admin.md#refund)).
- A draft order gets no payment link; before, deleting the draft order unlinked its payment collections without a check
  ([Effects on the rest of the shop](setup.md#effects-on-the-rest-of-the-shop)). 0.4 answers 404 on the link page of a
  draft order, so links that 0.3 created for draft orders can no longer be paid after the update. Let them be paid
  before you update, or convert the draft order. Deleting such a draft order still unlinks its collection without a
  check.
- The four workflows of the payment link and the workflows that delete payment sessions or capture or refund PayPal
  money are refused on the admin run route and on both steps routes; `DELETE /admin/payment-collections/:id` is refused
  while PayPal holds money ([Workflow routes](admin.md#workflow-routes-and-payment-collections)).
- The payment-link token is removed from every `/store/carts*` and `/store/orders*` response
  ([Storefront](storefront.md#checkout)).
- Creating a payment link with an invalid `STOREFRONT_URL` fails before the link is stored and `payment_link.created` is
  emitted.
- The example backend no longer passes an unused `name` to `notification-local`, and its order confirmation is in
  English.
- Tests now refund a capture in full, check that every webhook event the plugin handles is required or explained, and
  pin the Medusa details the plugin relies on without a public API ([Test layers](contributing.md#test-layers)).

## 0.3.0

### When updating from 0.2

- Nothing is required. To use `disable_funding`, return `data.disable_funding` of the payment session from your
  storefront's own code and pass it to the component as `disableFunding` ([Storefront](storefront.md#checkout)).
- If you use Redis, register `@medusajs/medusa/cache-redis` as well, so that the status page can show the last
  reconciliation run ([Redis](setup.md#redis)).

### New

- A PayPal status page in the admin under Settings → PayPal. It shows whether the credentials work, the webhook and its
  events, the Transaction Search permission, the last reconciliation run and the settings in effect. It never shows the
  secret ([PayPal status page](admin.md#paypal-status-page)).
- Provider options `brand_name` and `soft_descriptor` set the shop name PayPal shows and the text on the buyer's
  statement ([Provider options](setup.md#provider-options)).
- Provider option `disable_funding` hides PayPal buttons such as Pay Later or card. It only hides buttons; PayPal's own
  window still offers what the buyer's account allows.

### Fixed

- A webhook is processed again when PayPal's signature check cannot be reached. This needs Medusa's Redis event bus;
  without it the event is dropped as before and reconciliation picks the change up
  ([Failed webhooks](operations.md#failed-webhooks)).
- The time one webhook may wait for an unresponsive PayPal is now limited.

## 0.2.0

### When updating from 0.1

- Turn on "Transaction Search" for your PayPal REST app, in sandbox and live. The plugin now needs it
  ([Transaction Search](setup.md#transaction-search)).
- Add `PAYMENT.CAPTURE.REFUNDED` and `PAYMENT.AUTHORIZATION.VOIDED` to your webhook. If they are missing, you get the
  `webhook-events-missing` alert once a day ([Webhook](setup.md#webhook)).
- Delete `PAYPAL_TRANSACTION_SEARCH` from your `.env`. It does nothing anymore
  ([Environment variables](setup.md#environment-variables)).
- PayPal credentials now come only from the provider entry in `medusa-config.ts` (keep `id: 'paypal'`). The plugin no
  longer reads `PAYPAL_CLIENT_ID` and the like on its own ([`medusa-config.ts`](setup.md#medusa-configts)).
- Pass `auto_capture` as a boolean via `flagOf`. A string such as `"false"` now stops the start
  ([Provider options](setup.md#provider-options)).

### New

- Runs on Node 22 and 24 as well as 26.
- Reconciliation picks up changes faster. Refund and void webhooks trigger it right away, and Transaction Search covers
  the last 7 days every hour ([Reconciliation](alerts.md#reconciliation)).
- The admin shows which PayPal button the buyer paid with (PayPal, card, SEPA, …). To get this, send `fundingSource`
  from `onApprove` as `paypal_funding_source` when you complete the cart ([Storefront](storefront.md#checkout)).
- `addCompleteCartValidation` lets you add your own cart-completion check next to the PayPal check.
- By default, `retrievePayment` returns no buyer data now. The new `retrieve_fields` option adds the parts you need.

### Fixed

- Payment links: a link is refused while another provider's session may still take money. Unpaid sessions of other
  providers are removed when you issue the link.
- Store order responses include payment collections again. Only the payment-link token is hidden.
- Webhooks for deleted payment sessions are recognised in every backend process, including after a restart.
- Reconciliation no longer voids anything for PayPal transactions it can't match to a session; it only reports them.
  Disputed captures are no longer reported as missing or refunded.
- When PayPal rejects the credentials, the error gives PayPal's reason. Webhooks dropped for missing signature headers
  are logged, and dispute alerts name the payment session.
