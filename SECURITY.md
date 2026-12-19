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
