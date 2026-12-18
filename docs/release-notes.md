# Release notes

Newest version first.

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
