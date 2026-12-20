# Security policy

For anyone who found a security problem in this package: how to report it and what is in scope.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub:
[Report a vulnerability](https://github.com/bhofstaetter/medusa-paypal/security/advisories/new).

Helpful in a report:

- the plugin version and the Medusa version
- what an attacker can do, and what they need for it (for example a customer account or a payment link)
- steps or a request that reproduce it

Never include PayPal credentials, access tokens or real customer data. Sandbox data is enough.

This is a one-person project. Reports are answered as soon as possible, and you are told when a fix is released. Please
keep the details private until then.

## Supported versions

Only the latest release on npm receives security fixes.

## Scope

In scope is the code of this package: the payment provider, the API routes, the workflows, the scheduled job and the
subscribers, the admin extensions, the storefront component and the examples. Problems in Medusa or at PayPal belong to
their own security contacts.

## Payment link token

The token of a payment link is a secret that lets its holder pay the open amount of an order; it is not a login.

- It is 32 random bytes in base64url, stored as plain text in `metadata.payment_link_token` of the payment collection
  and compared in constant time. It does not expire.
- It is part of the link only in the URL fragment (`#token=…`), which the browser does not send to a server. The store
  routes of the link take it in the header `x-payment-link-token` or in the body, never from the query: Medusa's request
  log records URLs with their query.
- Store responses of `/store/carts*` and `/store/orders*` have it removed from the `metadata` of payment collections
  (`hidePaymentLinkTokens` in `src/api/middlewares.ts`); the database holds it as plain text.

Details: [Payment link page](docs/storefront.md#payment-link-page).
