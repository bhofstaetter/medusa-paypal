# Release notes

For everyone who updates the plugin: what changed in each version and what to do when updating. Newest version first.

## 0.4.0

### When updating from 0.3

- Keep Medusa at 2.23.x or 2.24.0. From 2.24.1 on, every payment session request fails with
  `Failed to acquire lock for key "cart_…"`, with 0.3 as well; the peer range is now `>=2.23.0 <2.24.1`
  ([Compatibility](../README.md#compatibility)).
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
  other refund. A subscriber that mails the customer on it mails here too ([Refund](admin.md#refund)).

### New

- Checkout by redirect: provider options `return_url` and `cancel_url` send the buyer to PayPal's page and back, as an
  alternative to the buttons. The payment session's data then has `approve_url` (https only). Both URLs must be set
  together, as absolute http or https URLs written as the URL parser writes them, without user info or `#` and only with
  characters PayPal takes; the start error names every rule ([Setup](setup.md#provider-options)). The PayPal status page
  lists both. Limits: payment links keep the buttons, and there is one return and cancel URL per backend
  ([Checkout by redirect](storefront.md#checkout-by-redirect)).

### Fixed

- The payment link routes answer 409 `payment_link_busy` while another request holds the payment link, with Medusa's
  in-memory locking as well; before, only Redis locking gave 409 and the in-memory one a 500
  ([Payment link page](storefront.md#payment-link-page)).
- A refund that waits too long for another refund of the same payment answers with the plugin's own text, which says
  what to do, instead of Medusa's general conflict text ([Refund](admin.md#refund)).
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
