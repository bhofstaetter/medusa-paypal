# Setup

For whoever connects a shop to PayPal: part 1 is done at PayPal, part 2 in the Medusa backend (`medusa-config.ts`,
options, environment variables, email, Redis, the order confirmation and the effects on the rest of the shop).

Where to start:

- Operators, without code: [At PayPal](#at-paypal): app, webhook, Transaction Search, account settings and currencies.
- Developers: [In the backend](#in-the-backend), then [Storefront](storefront.md). The admin API, events, payment data
  and error messages are in [Reference](reference.md).

## At PayPal

### PayPal app

Create one REST app per environment in the PayPal developer dashboard. Client ID, secret and webhook ID must come from
the same app: PayPal sends an app's events only to that app's webhooks
([PayPal docs](https://developer.paypal.com/api/rest/webhooks/)). The app needs the feature
[Transaction Search](#transaction-search).

### Webhook

Add a webhook to the app with the URL `https://<public backend URL>/hooks/payment/paypal_paypal`. The plugin checks the
signature of every delivered event with one call to PayPal, so subscribe only to the events you need.

| Event                                   | Subscribe                  | What the plugin does                                                 |
| --------------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| `CHECKOUT.ORDER.APPROVED`               | yes                        | Completes the purchase, even if the buyer closes the tab             |
| `PAYMENT.AUTHORIZATION.CREATED`         | yes                        | Same, for an authorization                                           |
| `PAYMENT.CAPTURE.COMPLETED`             | yes                        | Records the capture; creates a missing order (for example `PENDING`) |
| `PAYMENT.CAPTURE.PENDING`               | yes                        | [Alert](alerts.md)                                                   |
| `PAYMENT.CAPTURE.REVERSED`, `.DECLINED` | yes                        | Alert; reconciles the payment at once                                |
| `PAYMENT.CAPTURE.DENIED`                | if the dashboard offers it | Alert; reconciles the payment at once                                |
| `PAYMENT.CAPTURE.REFUNDED`              | yes                        | Reconciles the payment at once: records a refund made in PayPal      |
| `PAYMENT.AUTHORIZATION.VOIDED`          | yes                        | Reconciles the payment at once: reports a void made in PayPal        |
| `PAYMENT.REFUND.PENDING`                | yes                        | Alert                                                                |
| `PAYMENT.REFUND.FAILED`                 | yes                        | Alert; reconciles the payment at once                                |
| `CUSTOMER.DISPUTE.CREATED`              | yes                        | Alert                                                                |
| other `CUSTOMER.DISPUTE.*`              | optional                   | Alert with the default text                                          |
| `RISK.DISPUTE.CREATED`                  | no                         | Alert with the default text, duplicates `CUSTOMER.DISPUTE.CREATED`   |

Required events, to copy:

```text
CHECKOUT.ORDER.APPROVED
PAYMENT.AUTHORIZATION.CREATED
PAYMENT.AUTHORIZATION.VOIDED
PAYMENT.CAPTURE.COMPLETED
PAYMENT.CAPTURE.PENDING
PAYMENT.CAPTURE.REFUNDED
PAYMENT.CAPTURE.REVERSED
PAYMENT.CAPTURE.DECLINED
PAYMENT.REFUND.PENDING
PAYMENT.REFUND.FAILED
CUSTOMER.DISPUTE.CREATED
```

Also `PAYMENT.CAPTURE.DENIED` whenever the dashboard offers it. It is optional because PayPal lists it under Payments v1
and Marketplaces; for the Orders v2 checkout this plugin uses, a refused capture arrives as `PAYMENT.CAPTURE.DECLINED`
(the Payments v2 capture status has no `DENIED`). The status page and the daily check do not require it.

"Reconciles the payment at once" means: the plugin finds the payment session by the session ID or the PayPal IDs in the
event and runs [reconciliation](alerts.md#reconciliation) for it right away, instead of waiting for Transaction Search.
A refund Medusa itself made is left to Medusa.

Once a day, in the run at 00:00 UTC, reconciliation reads the webhook (by `webhook_id`) from PayPal. If a required event
is missing, it logs `[paypal] ALERT webhook-events-missing: …` on level `error` and sends the alert
`webhook-events-missing` by feed and mail, once a day until the events are added. A webhook for all events (`*`) counts
as complete. Without the events, reconciliation still finds the changes through Transaction Search, a few hours later.

The first three events and `PAYMENT.AUTHORIZATION.VOIDED` of a session that the database does not hold count as events
of a deleted session: the plugin does not pass them to Medusa and, if PayPal holds money for it or the buyer approved
it, raises `money-for-deleted-session` or `approval-for-deleted-session` ([alerts](alerts.md)). So use one PayPal app
per shop: its webhooks must reach only that shop's backend. A second shop, or a second backend with its own database
such as staging, needs its own app.

The plugin drops every other event after the signature check. A wrong webhook ID shows only in the log:
[Webhooks are rejected](troubleshooting.md#webhooks-are-rejected).

### Transaction Search

**Required.** Reconciliation learns from PayPal's Transaction Search what changed at PayPal, so that it does not have to
read every PayPal order every hour ([Reconciliation](alerts.md#reconciliation)).

1. In the PayPal developer dashboard, open the REST app (sandbox and live each), and under its features enable
   "Transaction Search". Save. Access tokens issued before keep the old permissions until they expire, up to 9 hours
   ([PayPal](https://developer.paypal.com/community/blog/PayPal_AG_Grid_Part_1/)).
2. Nothing to set in the shop.
3. After the next full hour, the log has no line `[paypal] ALERT transaction-search-not-permitted`.

If the permission is missing, every run logs `[paypal] ALERT transaction-search-not-permitted …` on level `error`, and
the alert `transaction-search-not-permitted` comes once a day by feed and mail. Reconciliation then still checks recent
sessions, open authorizations, canceled orders and the sessions webhooks name, but notices other changes at PayPal only
in its weekly check.

**Other shops on the same PayPal account.** Transaction Search lists the transactions of the whole account
([PayPal's API spec](https://github.com/paypal/paypal-rest-api-specifications/blob/main/openapi/reporting_transactions_v1.json):
"the history of transactions for a PayPal account"), also those of other shops, apps or test setups. Reconciliation acts
only on transactions of payment sessions this database knows. For an authorization or capture of a session it does not
know, it changes nothing at PayPal and only reports it (`authorization-without-session`, `capture-without-session`),
since it cannot tell a deleted session of this shop from a session of another one. So several shops can share one PayPal
account; each needs its own app for its webhooks (see [Webhook](#webhook)).

### PayPal account settings

- **Currencies:** Check the payment receiving preferences in the PayPal account for every shop currency. A payment in a
  currency the account does not hold stays pending until you accept it in the account, unless the preferences accept it
  ([PayPal docs](https://developer.paypal.com/api/nvp-soap/currency-codes)). The capture is then `PENDING` with the
  reason `RECEIVING_PREFERENCE_MANDATES_MANUAL_ACTION`.
- **Receiving limits:** If PayPal declines because of a limit, the alert `receiving-limit-exceeded` follows. Verify the
  account before going live.
- **User rights:** Let staff refund in Medusa, not in the PayPal account. A refund made in PayPal reaches Medusa only
  through the webhook `PAYMENT.CAPTURE.REFUNDED` or reconciliation.

### Supported currencies

With 2 decimal places: AUD, BRL, CAD, CHF, CNY, CZK, DKK, EUR, GBP, HKD, ILS, MXN, MYR, NOK, NZD, PHP, PLN, SEK, SGD,
THB, USD. Without decimal places: HUF, JPY, TWD. Amounts are rounded half up. For any other currency the provider
rejects the payment session with `PayPal does not support currency "<code>"`.

## In the backend

### `medusa-config.ts`

The package is a plugin and a payment provider. Register both. The plugin reads no plugin options. It creates no tables
of its own and ships no migrations, so it needs no database migration. The smallest entry, with your own
`projectConfig`:

```ts
import { flagOf } from '@bhofstaetter/medusa-paypal/env-flag';
import { defineConfig, loadEnv } from '@medusajs/framework/utils';

loadEnv(process.env.NODE_ENV || 'development', process.cwd());

module.exports = defineConfig({
  // keep the projectConfig of your project; this one is from create-medusa-app's starter
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    http: {
      storeCors: process.env.STORE_CORS!,
      adminCors: process.env.ADMIN_CORS!,
      authCors: process.env.AUTH_CORS!,
      jwtSecret: process.env.JWT_SECRET,
      cookieSecret: process.env.COOKIE_SECRET,
    },
  },
  plugins: [{ resolve: '@bhofstaetter/medusa-paypal', options: {} }],
  modules: [
    {
      resolve: '@medusajs/medusa/payment',
      options: {
        providers: [
          {
            resolve: '@bhofstaetter/medusa-paypal/providers/paypal',
            id: 'paypal',
            options: {
              client_id: process.env.PAYPAL_CLIENT_ID,
              client_secret: process.env.PAYPAL_CLIENT_SECRET,
              webhook_id: process.env.PAYPAL_WEBHOOK_ID,
              environment: process.env.PAYPAL_ENVIRONMENT,
              auto_capture: flagOf('PAYPAL_AUTO_CAPTURE', process.env.PAYPAL_AUTO_CAPTURE) ?? true,
            },
          },
        ],
      },
    },
  ],
});
```

Alerts and mails also need notification providers ([Email](#email)). The example
[`examples/backend/medusa-config.ts`](../examples/backend/medusa-config.ts) adds three things (and the switches
`LOCKING_POSTGRES` for the integration tests and `DISABLE_MEDUSA_ADMIN` for a server without a built admin) and has no
`projectConfig`, so copy its parts, not the whole file:

- The payment module only if `PAYPAL_CLIENT_ID` is set, so that the backend starts without PayPal (see "Without PayPal"
  below).
- Medusa's Redis modules if `REDIS_URL` is set ([Redis](#redis)).
- `notification-local` for the channels `feed` and `email`, `email` only outside `NODE_ENV=production`
  ([Email](#email)).

Rules for the entry:

- Do not change `id: 'paypal'`. It produces the provider ID `pp_paypal_paypal`, part of the webhook URL. With another id
  or without one, the backend does not start:
  `Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found …`. If `resolve` is the provider
  object itself, not a string, the same error comes only at the first use. Providers of other plugins may have any `id`
  or none.
- Middlewares, payment links and reconciliation take `client_id`, `client_secret`, `environment` and `webhook_id` from
  this provider entry, also when `resolve` is a path to the provider instead of
  `@bhofstaetter/medusa-paypal/providers/paypal`; they do not read the environment.
- `flagOf` (from `@bhofstaetter/medusa-paypal/env-flag`) turns an empty, `true` or `false` variable into `undefined` or
  a boolean and stops the start on any other value with `<name> must be empty, "true" or "false", got "<value>"`, which
  names the variable, not the option.
  - Required for `auto_capture`: pass `flagOf('PAYPAL_AUTO_CAPTURE', process.env.PAYPAL_AUTO_CAPTURE) ?? true`, as in
    the example. The provider accepts only a boolean; a string such as `"false"` stops the start.
  - Optional for `PAYPAL_RECONCILIATION_AUTO_VOID`: the plugin reads it itself. Calling `flagOf` on it in
    `medusa-config.ts` makes a typo stop the start instead of failing reconciliation.
- The plugin uses `completeCartWorkflow.hooks.validate`, and Medusa allows only one handler per hook: a second one stops
  the start with `Cannot define multiple hook handlers`. Add your own check to the plugin's handler instead, for example
  in `src/workflows/hooks/complete-cart.ts` of the shop. It runs after the PayPal check, with the same input and context
  as a hook handler; throw to refuse the completion. You can call `addCompleteCartValidation` several times; the checks
  run in the order you added them, and the first one that throws refuses the completion.

  ```ts
  import { addCompleteCartValidation } from '@bhofstaetter/medusa-paypal/paypal-checkout';

  addCompleteCartValidation(async ({ cart }, { container }) => {
    // throw a MedusaError to refuse
  });
  ```

  The type of such a check is exported as `CompleteCartValidation` from the same entry point: a function with the
  arguments of a `completeCartWorkflow.hooks.validate` handler.

**Without PayPal** (conditional entry, empty `PAYPAL_CLIENT_ID`, so no provider entry) the plugin stays loaded:

- Reconciliation does nothing.
- The middleware locks still apply.
- You can create payment links, but buyers cannot pay them.
- Abandoning a payment-link payment is refused, because PayPal is not set up.
- Carts with a paid PayPal payment session answer changes with 500
  `PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed`.
- There is no PayPal checkout, no capture and no refund through Medusa.

Without the conditional entry, the backend does not start with an empty client ID
([Missing or invalid values](#provider-options)). The message names the option.

### Provider options

| Option            | Required | Default   | Meaning                                                                 |
| ----------------- | -------- | --------- | ----------------------------------------------------------------------- |
| `client_id`       | yes      | –         | Client ID of the REST app                                               |
| `client_secret`   | yes      | –         | Secret of the REST app                                                  |
| `webhook_id`      | yes      | –         | ID of the PayPal webhook, for signature check                           |
| `environment`     | no       | `sandbox` | `sandbox` or `production`                                               |
| `auto_capture`    | no       | `true`    | [Capture mode](admin.md#capture-mode)                                   |
| `retrieve_fields` | no       | none      | Parts of the PayPal order that `retrievePayment` adds                   |
| `brand_name`      | no       | none      | Shop name PayPal shows the buyer instead of the account's business name |
| `soft_descriptor` | no       | none      | Text after your account's descriptor on the buyer's card statement      |
| `disable_funding` | no       | none      | Funding sources whose buttons the storefront hides                      |
| `return_url`      | no       | none      | Page PayPal sends the buyer to after approval (checkout by redirect)    |
| `cancel_url`      | no       | none      | Page PayPal sends the buyer to on cancel (checkout by redirect)         |

`retrievePayment` returns the plugin's payment data (session and PayPal order ID, intent, amount, currency, live order
status, authorization and capture ID) and by default no buyer data. Medusa itself does not call it. To add parts of the
PayPal order, list them as dot paths; a path through a list applies to each element. The parts arrive under
`paypal_order` in their original structure, paths the order does not have add nothing:

```ts
options: {
  // …
  // retrieve_fields: ['payer.email_address', 'purchase_units.shipping', 'payment_source'],
},
```

`brand_name` and `soft_descriptor` go into every new PayPal order, also those of payment links; orders created before a
change keep their values. PayPal shows the brand name on its payment page and returns it in the order under
`purchase_units[].payee.display_data.brand_name`. The statement shows `PAYPAL *`, the descriptor from the account's
payment receiving preferences and then the soft descriptor, cut at 22 characters in total. Without the options the order
request is the same as before.

`disable_funding` lists PayPal JS SDK funding sources (`card`, `credit`, `paylater`, `bancontact`, `blik`, `eps`,
`giropay`, `ideal`, `mercadopago`, `mybank`, `p24`, `sepa`, `sofort`, `venmo`), for example `['paylater', 'credit']`.
New payment sessions carry the list as `disable_funding` in their payment data, and the storefront component hands it to
the PayPal JS SDK ([Storefront](storefront.md#component-paypalpayment)), at checkout and on payment-link pages. It only
hides buttons: the plugin does not refuse or flag a payment made with a listed source. The `payment_source` of PayPal's
order has no entry for Pay Later, PayPal Credit or SEPA, so the backend cannot tell them from a PayPal payment, and a
storefront can load the SDK without the list. The PayPal button itself cannot be disabled. Inside PayPal's own window
the buyer still saw Pay Later with `paylater` disabled, next to bank account and card (measured in the sandbox).

`return_url` and `cancel_url` only work together: absolute http or https URLs, written exactly as the URL parser writes
them (`new URL(url).href`: lowercase scheme and host, an ASCII host, a path such as `https://shop.example/`), without
user info or `#`, and only with the characters of RFC 3986 (letters, digits, `-._~!$&'()*+,;=:@/?` and `%` with two hex
digits). The plugin refuses any other value at startup. The sandbox refused backslashes, white space, control
characters, `|`, `^`, `{`, `[` in the path and a broken `%` only when an order was created, and it took
`https://shop.example@evil.example/` and sent the buyer to `evil.example`. It took URLs of 8000 characters; the plugin
sets no length limit. Then every new PayPal order gets the URLs with `user_action: PAY_NOW`, also an order the buyer
pays with the buttons; the buttons' popup looks the same as without the options (measured in the sandbox). The payment
session's data has `approve_url`, PayPal's https link for the buyer. PayPal appends `token` (and `PayerID` on return) to
the URLs. Orders of payment links carry them too, but the payment-link route hands out no `approve_url`, and the buttons
never use the URLs: after approval PayPal's popup, or the overlay the JS SDK opens when the popup is blocked, closes and
`onApprove` runs; after cancel the popup closes and the page stays (measured in the sandbox, with and without the
options). Keep `token` and `PayerID` out of the URLs' own query, as PayPal appends them. Use https in production: http
is accepted for a local shop, but it exposes the PayPal order id of the return. Leave both options out instead of
setting them empty: an empty value stops the start. Without the options nothing changes and there is no `approve_url`
([Checkout by redirect](storefront.md#checkout-by-redirect)).

Missing or invalid values:

- `client_id`, `client_secret`, `webhook_id` missing or empty: the start stops with
  `PayPal option "<name>" is required`.
- `webhook_id` wrong: the start succeeds, but every webhook is rejected
  ([Webhooks are rejected](troubleshooting.md#webhooks-are-rejected)).
- `environment` with any other value, **including the empty string**: the start stops with
  `PayPal option "environment" must be sandbox or production`.
- `auto_capture` other than `true`, `false` or unset, **including the string `"false"`**: the start stops with
  `PayPal option "auto_capture" must be true or false; read an environment variable with flagOf`.
- `retrieve_fields` other than a list of lowercase dot paths, or with a `constructor` or `prototype` segment: the start
  stops with
  `PayPal option "retrieve_fields" must be a list of dot paths into the PayPal order, such as "payer.email_address"`,
  followed by the first invalid entry.
- `brand_name` empty, longer than 127 characters (UTF-16 units, an emoji counts twice) or with a control character such
  as a line break: the start stops with `PayPal option "brand_name" must be 1 to 127 characters on one line`.
- `soft_descriptor` empty, longer than 22 characters (PayPal cuts the rest off) or with other characters than PayPal
  lists: the start stops with
  `PayPal option "soft_descriptor" must be 1 to 22 characters of A-Z, a-z, 0-9, space, dash, period and asterisk`.
- `disable_funding` not a list, empty, or with a value outside the list above: the start stops with
  `PayPal option "disable_funding" must be a non-empty list of PayPal JS SDK funding sources: card, …`.
- Only one of `return_url` and `cancel_url`, or a value that is not an absolute http or https URL in the parser's own
  spelling, or has user info, a `#` or a character outside RFC 3986: the start stops with
  `PayPal options "return_url" and "cancel_url" must be set together, each an absolute http or https URL written exactly as new URL(url).href writes it (lower-case scheme and host, "/" after a host without path, no default port, non-ASCII characters percent-encoded), without user info, without "#", and with only RFC 3986 characters ("%" only before two hex digits; no space, backslash, control character, | ^ [ ] { })`.

### Environment variables

| Variable                                   | Read by | Purpose                                                  |
| ------------------------------------------ | ------- | -------------------------------------------------------- |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | config  | Options `client_id`, `client_secret`                     |
| `PAYPAL_WEBHOOK_ID`                        | config  | Option `webhook_id`                                      |
| `PAYPAL_ENVIRONMENT`                       | config  | Option `environment`, `production` for live              |
| `PAYPAL_AUTO_CAPTURE`                      | config  | Option `auto_capture` through `flagOf`                   |
| `PAYPAL_DISABLE_FUNDING`                   | config  | Option `disable_funding` in the example, comma-separated |
| `PAYPAL_RECONCILIATION_AUTO_VOID`          | plugin  | `false` turns off every automatic void of reconciliation |
| `STOREFRONT_URL`                           | plugin  | Base of payment links; trailing `/` is removed           |
| `SHOP_ALERT_EMAIL`                         | plugin  | Exactly one recipient for alert mails                    |
| `SHOP_NOTIFICATION_LOCALE`                 | plugin  | Language of alerts and mails ([Languages](#languages))   |
| `REDIS_URL` (any name)                     | config  | Medusa's Redis modules, from two backend processes on    |

Missing or invalid values:

- `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`: see the options `client_id`, `client_secret`.
- `PAYPAL_WEBHOOK_ID`: see the option `webhook_id`.
- `PAYPAL_ENVIRONMENT`: **never set it empty** (`PAYPAL_ENVIRONMENT=`). The option becomes `''` and the start stops. For
  the sandbox, leave the line out.
- `PAYPAL_AUTO_CAPTURE`: empty or missing means `true`. Any value other than `true` or `false` stops the start.
- `PAYPAL_DISABLE_FUNDING`: empty or missing sets no `disable_funding`. A value outside the list of the option stops the
  start.
- `PAYPAL_TRANSACTION_SEARCH`: removed, it no longer has an effect. If it is still set, reconciliation logs once per
  process `[paypal] PAYPAL_TRANSACTION_SEARCH no longer has an effect: …` on level `info`; remove the line.
- `PAYPAL_RECONCILIATION_AUTO_VOID`: empty or missing means `true`, so reconciliation voids as described in
  [Reconciliation](alerts.md#reconciliation). Set `false` only after a database restore
  ([After a database restore](troubleshooting.md#after-a-database-restore)).
- `PAYPAL_RECONCILIATION_AUTO_VOID` accepts only empty, `true` or `false`. Any other value stops the start if you added
  the `flagOf` check in `medusa-config.ts`. Without the check, every hourly run fails, and so does every reconciliation
  that a webhook starts.
- `STOREFRONT_URL` missing or not an absolute `http(s)` URL: `POST /admin/payment-links` answers 400
  `STOREFRONT_URL must be an absolute http(s) URL`.
- `SHOP_ALERT_EMAIL` empty: alerts go only to the feed (the notifications behind the bell in the admin), with a warning
  in the log for each mail alert.
- `SHOP_NOTIFICATION_LOCALE` empty or missing: English. An unsupported language also means English, and the log shows
  once per process `[shop] SHOP_NOTIFICATION_LOCALE "<tag>" is not supported (de, en), notifications go out in English`.
  It never stops the start.

### `.env` templates

Backend, next to Medusa's own variables:

```sh
# PayPal, required
PAYPAL_CLIENT_ID=<client ID of the REST app>
PAYPAL_CLIENT_SECRET=<secret of the REST app>
PAYPAL_WEBHOOK_ID=<ID of the webhook>
# Live only; for the sandbox leave the line out, never set it empty
# PAYPAL_ENVIRONMENT=production
# Optional switches; empty means the default (see the list above)
PAYPAL_AUTO_CAPTURE=
PAYPAL_RECONCILIATION_AUTO_VOID=
SHOP_NOTIFICATION_LOCALE=
# Optional; remove the # only for what you use
# STOREFRONT_URL=https://shop.example
# SHOP_ALERT_EMAIL=alerts@shop.example
# Only if Redis runs: with the example medusa-config.ts, a set REDIS_URL registers Medusa's Redis modules
# REDIS_URL=redis://localhost:6379
```

Keep `REDIS_URL` commented out unless Redis runs: with the example `medusa-config.ts`, any value registers Medusa's
event bus, workflow engine, caching and locking modules for Redis ([Redis](#redis)).

Storefront. The names come from the [storefront example](storefront.md#checkout); the plugin reads none of them.

```sh
MEDUSA_BACKEND_URL=https://api.shop.example
MEDUSA_PUBLISHABLE_KEY=<publishable key from the Medusa admin>
# Public client ID of the same REST app; the secret never goes into the storefront
PAYPAL_CLIENT_ID=<client ID of the REST app>
```

### Email

The plugin sends plain text through Medusa's notification module on the channel `email`:

| `template`     | Recipient                  | `data`                                                              |
| -------------- | -------------------------- | ------------------------------------------------------------------- |
| `paypal-alert` | `SHOP_ALERT_EMAIL`         | `{ subject, text, locale, kind, reference, ids, amount }`           |
| `payment-link` | Email address of the order | `{ subject, text, locale, display_id, amount, currency_code, url }` |

`subject` and `text` are the finished default in the language `locale`. The other fields let your own template render
the mail in any language:

- `paypal-alert`: `kind` is the [alert kind](alerts.md#alert-kinds). `ids` holds the IDs of the alert, such as
  `session_id` or `capture_id`. `amount` is `{ currency_code, value }` or `null`.
- `payment-link`: `display_id` is the order number, `amount` the open amount as a number, `url` the payment link with
  its token.

Feed entries go to the channel `feed` with `template: 'admin-ui'` and `data: { title, description }`.

To handle alerts or new payment links in your own code, for example to open a ticket, subscribe to the events
`paypal.alert` and `payment_link.created` ([Events](reference.md#events)).

Any email provider fits that sends `data.subject` as subject and `data.text` as text. How to write one:
[Medusa: create a notification module provider](https://docs.medusajs.com/resources/references/notification-provider-module).

Only one provider per channel is allowed. For development without SMTP, use `notification-local` with
`channels: ['feed', 'email']`; mails then appear in the log. Do not do this in production: customer mails, including the
payment link token, would only land in the log. The example `medusa-config.ts` therefore gives `email` to
`notification-local` only outside `NODE_ENV=production`.

Stored notifications contain the text, for the payment link mail including the token.

### Languages

Alerts in feed and mail use `SHOP_NOTIFICATION_LOCALE`. The value is a BCP-47 tag such as `de-AT`; only the language
part counts. The plugin ships `de` and `en`; anything else means English
([missing or invalid values](#environment-variables)). The payment link mail uses the language of the order, if the
storefront sets it ([storefront](storefront.md#before-you-start)); otherwise `SHOP_NOTIFICATION_LOCALE`.

The two admin widgets and the PayPal status page follow the admin user's language: German or English, otherwise English.
To add a language, translate the namespaces `bhofstaetter-medusa-paypal.OrderPaymentLink`,
`bhofstaetter-medusa-paypal.OrderPaypalFees` and `bhofstaetter-medusa-paypal.PayPalStatus` (keys in
[`src/admin/i18n/index.ts`](../src/admin/i18n/index.ts) of the repository; the npm package has them only compiled into
`.medusa/server/src/admin/index.js`) in the shop's `src/admin/i18n`
([Medusa: admin translations](https://docs.medusajs.com/learn/fundamentals/admin/translations)). The widgets need the
peer dependency `react-i18next` (`^18.0.1`).

Not translated: when the backend refuses to abandon a payment-link payment, the widget shows the backend's reason. These
reasons are English, whatever the admin language. Error messages of the provider, for example on capture, are English.

### Order confirmation

The plugin sends no order confirmation. If you send it on `order.placed`, you need a fallback. If the backend stops
during cart completion, the order is created but `order.placed` never fires. When the webhook later records the payment,
Medusa fires `payment.captured`.

Example with two subscribers and a shared idempotency key, so that the mail goes out only once:
[`order-placed.ts`](../examples/backend/src/subscribers/order-placed.ts),
[`payment-captured.ts`](../examples/backend/src/subscribers/payment-captured.ts) and
[`order-confirmation.ts`](../examples/backend/src/lib/order-confirmation.ts). `payment-captured.ts` handles only
checkout payments: collections of a cart, no payment links, no canceled orders.

In manual-capture mode, `payment.captured` fires only when someone captures the payment, in the admin or in PayPal. The
confirmation through `order.placed` is not affected.

### Redis

Without Redis, locks and events work only inside one process. This affects cart completion, payment links, refunds and
cleanup of old sessions. Accepted webhooks stay only in memory and are lost on restart. Without Redis, run exactly one
backend process.

With Redis, processes share locks, event bus and workflow engine, and webhooks survive a restart. Several backend
processes against one database and one Redis work: the integration tests run two servers (`MEDUSA_WORKER_MODE=server`)
and two workers (`MEDUSA_WORKER_MODE=worker`) as separate processes and let them complete the same cart, refund the same
payment and start the hourly run at the same time, with the Redis and with the Postgres
[locking provider](#locking-providers). Use the Redis provider with several processes; the Postgres one additionally
needs a [`lock_timeout`](#postgres-locking-with-several-processes). Not tested: more processes, several hosts, Redis
Cluster and a Redis that fails while they run.

With separate servers and workers:

- Webhooks, alerts and the hourly reconciliation run only in a worker (or in the default mode `shared`). A server
  answers PayPal's webhook with 200 and puts it into the queue; without a running worker it stays there unprocessed.
- Give every process the same environment, also the variables of this plugin: a worker captures, voids and sends the
  alerts.

```ts
const redisUrl = process.env.REDIS_URL;
// projectConfig: { redisUrl, … }
// in modules:
{
  resolve: '@medusajs/medusa/event-bus-redis',
  // Medusa runs a webhook up to 3 times, the first after 5 s, and each run waits 30 s for the cart lock. With 60 s
  // between runs, the second run (95 to 125 s) outlasts the 120 s lock an aborted completion leaves
  options: { redisUrl, jobOptions: { backoff: { type: 'fixed', delay: 60_000 } } },
},
{ resolve: '@medusajs/medusa/workflow-engine-redis', options: { redis: { redisUrl } } },
// Shares the last reconciliation run of the PayPal status page between processes and across restarts
{
  resolve: '@medusajs/medusa/caching',
  options: {
    providers: [
      { resolve: '@medusajs/medusa/caching-redis', id: 'caching-redis', is_default: true, options: { redisUrl } },
    ],
  },
},
{
  resolve: '@medusajs/medusa/locking',
  options: {
    providers: [
      { resolve: '@medusajs/medusa/locking-redis', id: 'locking-redis', is_default: true, options: { redisUrl } },
    ],
  },
},
```

The status page keeps its data in Medusa's caching module (`Modules.CACHING`), which Medusa registers by default from
2.24.1 on with an in-memory provider; the old cache module (`@medusajs/medusa/cache-redis`) is not used. Without a
caching module the page works, uncached and without the last reconciliation run.

### Locking providers

The plugin takes its locks through Medusa's locking module and works with all three providers: in-memory (default, one
process), Redis (`locking-redis`) and Postgres (`locking-postgres`). The plugin takes the cart id (or, for a payment
collection without cart, `paypal:payment-collection:<id>`) with `acquire` and `release`, as Medusa's own
`acquireLockStep` does, so that both exclude each other; the lock lives at most 120 s (in memory and on Redis). Keys
that only the plugin takes (`payment-refund:<payment id>`, `paypal-reconciliation`,
`paypal-reconciliation:<session id>`) use `execute`.

Limits of the Postgres provider, measured with Medusa 2.24.1 and 2.25.0:

- A row that `acquire` writes never expires for another owner. A process that crashes between `acquire` and `release`
  blocks that cart or collection until the row is deleted. When a release fails, the log names the repair:
  `DELETE FROM locking WHERE owner_id = '<owner>'`. Medusa's own `acquireLockStep` has the same limit. `execute` leaves
  no row. See [Stuck cart lock](#stuck-cart-lock).
- With several processes, set `lock_timeout` ([below](#postgres-locking-with-several-processes)). In one process the
  plugin waits for its own keys in the process and does not ask the provider: a second refund of the same payment
  answers 409 `payment_refund_busy` after 30 s, a skipped session or run of the reconciliation after 1 s.
- Each running `execute` holds one connection of the database pool (maximum 10 by default). The reconciliation reads 2
  sessions at a time and at most 2 admin refunds run at once for this reason
  ([Reconciliation load](operations.md#reconciliation-load)).

Before you retry a refund that answered 409, look at the refunds of the payment: the other refund may already cover it.

#### Postgres locking with several processes

We recommend the Redis provider. If you use the Postgres one with several backend processes, set `lock_timeout` to 5 s,
for the whole database or only for the backend:

```sql
ALTER DATABASE "<database>" SET lock_timeout = '5s'; -- applies to new connections, so restart the backend
```

```bash
DATABASE_URL='postgres://…/medusa?options=-c%20lock_timeout%3D5s'
```

Without it, the database connection of a refused `execute` keeps waiting for the lock: knex gives up on the rollback
after 5 s (`lib/execution/transaction.js`, line 143) and puts the connection back into the pool, so the next query that
gets it hangs until the job of the other process ends. If two processes refuse each other's locks, both can hang
(measured once, for 80 s until it was stopped; two later measurements ended with the jobs). Medusa's own steps call
`execute` too, for example to reserve inventory, and `lock_timeout` covers them as well. Measured with two processes on
Medusa 2.24.1:

| While another process holds the lock                             | without `lock_timeout` | with 5 s         |
| ---------------------------------------------------------------- | ---------------------- | ---------------- |
| Second run of the reconciliation is skipped after                | 6 s                    | 5 s              |
| Second refund of the payment answers 409 after                   | 35 s                   | 5 s              |
| Reads of the refused process then hang (other job runs for 20 s) | 14 s                   | no (about 10 ms) |

What it costs: a second refund of the same payment gives up after 5 s if another process runs the first one; in the same
process it still waits up to 30 s. Every other wait for a lock ends after 5 s with an error as well, for row locks and
for the table locks of migrations; run `medusa db:migrate` with `lock_timeout=0` in its `DATABASE_URL` if it fails with
`canceling statement due to lock timeout`. Do not set it higher: with 10 s, reads hung for 4 s again.

Do not set `idle_in_transaction_session_timeout` below the longest job: Postgres then ends the connection that holds the
lock while the job goes on, and a second process starts the same job (measured with 2 s). A run of the reconciliation
can take [many minutes](operations.md#reconciliation-load).

#### Stuck cart lock

The typical case is a backend that crashes during a payment link on a payment collection with a cart. Its lock key is
the cart id (`cart_…`), or `paypal:payment-collection:<payment collection id>` for a collection without cart; the owner
is the id of the payment link workflow's transaction (`auto-` and 26 characters; after a crash in
`POST /admin/payment-links` a UUID). What you see, for that payment collection only:

- `POST /store/payment-links/:id/paypal` and `POST /store/payment-links/:id/complete` answer 409 `payment_link_busy`
  after 30 s, `POST /admin/payment-links/:id/abandon` after 10 s, `POST /admin/payment-links` for the order after 30 s.
- Medusa's own workflows that lock the cart id fail; `POST /store/payment-collections/:id/payment-sessions` answers 500
  `unknown_error` (measured with 2.24.1 and 2.25.0).
- The log shows `[paypal] lock of <keys> not acquired: Error: Failed to acquire lock for key "<key>"`. The quoted key
  after `for key` is the blocked one; `<keys>` can list several keys of one order.

The plugin writes each row with an expiry of 120 s, and none of its jobs runs that long, so an expired row of the plugin
belongs to no running job. The plugin's owner is `auto-` followed by 26 characters (`auto-01…`, the workflow transaction
id of a payment link) or a UUID (a store or admin route); both measured on the Postgres locking provider with 2.24.1.
Medusa locks the same cart id with its own rows, which may still belong to a running workflow after their expiry (10 s,
2 minutes for the completion of the cart): their owner is empty (`NULL`) or `create-payment-sessions:<uuid>`
(`@medusajs/core-flows` 2.24.1 to 2.25.0). Look at the row, then delete it only if it is the plugin's and has expired:

```sql
-- <key> is the quoted key after `for key` in the log line: cart_… or paypal:payment-collection:…
SELECT id, owner_id, expiration FROM locking WHERE id = '<key>';
DELETE FROM locking WHERE id = '<key>' AND expiration < NOW()
  AND owner_id ~ '^(auto-[0-9A-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$';
```

Repeat this for every key that blocks; a crash while the plugin held several keys can leave a row on each. The owner
formats are those of Medusa and of this plugin; another plugin that locks cart ids with UUID owners would match too, so
check the owner against your installed plugins. A row of Medusa that stays (a crash during Medusa's own workflow) is
Medusa's limit; delete it only once no request on that cart is running, for example with the backend stopped.

The table and its columns are those of `@medusajs/locking-postgres` (`dist/services/advisory-lock.js`, lines 47, 60 and
99 in 2.24.1 and 2.25.0). Another owner's row is refused without a look at its expiry (line 76). Do not call
`releaseAll()` without an owner: it empties the whole table (line 107).

### Effects on the rest of the shop

Some middlewares apply to every payment provider, even without the PayPal provider:

- `POST /admin/payment-collections` always answers 400
  (`POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment`).
  New collections come from confirmed order changes (order edits, claims, exchanges, returns, draft order edits) or from
  abandoning a payment-link payment.
- `POST /admin/workflows-executions/:workflow_id/run`, `…/steps/success` and `…/steps/failure` answer 400 for workflows
  that can change a cart, a payment collection, a payment session or a link (not `cancel-order`: cancelling voids or
  refunds on purpose, see [Cancel](admin.md#cancel)):
  `The workflow <id> can change links or the carts, payment collections and payment sessions that PayPal payments depend on; the plugin refuses to run it here`.
  The workflow IDs are `create-or-update-order-payment-collection`, `create-order-payment-collection`,
  `confirm-order-edit-request`, `confirm-claim-request`, `confirm-exchange-request`, `confirm-return-request`,
  `confirm-return-receive`, `confirm-draft-order-edit`, `request-draft-order-edit`, `cancel-payment-collection`,
  `create-payment-sessions`, `delete-payment-sessions`, `delete-order-payment-collectionworkflow` and the cart workflows
  that delete payment sessions: `update-cart`, `add-to-cart`, `update-line-item-in-cart`, `delete-line-items`,
  `add-shipping-method-to-cart`, `update-cart-promotions`, `update-tax-lines`, `transfer-cart-customer`,
  `refresh-cart-items` and `refresh-payment-collection-for-cart`, and those that change the cart's total without
  refreshing its collection, so a capture whose answer was lost no longer matches the cart:
  `refresh-cart-promotion-adjustments`, `create-cart-credit-lines`, `delete-cart-credit-lines`,
  `refresh-cart-shipping-methods` and `upsert-tax-lines` (no Medusa route runs these five by themselves: the two
  credit-line workflows run nowhere in Medusa, the other three only inside `refresh-cart-items` or
  `update-cart-promotions`, which the store cart routes run with the held check), and the generic link workflows
  `create-link`, `update-link`, `dismiss-link` and `batch-links`, which write any link their input names, such as the
  one of a cart to its payment collection (Medusa's admin and its JS SDK do not run workflows by ID). The block of the
  four link workflows is total, because the check sees only the ID, not the input: it also refuses a link that has
  nothing to do with payments, such as product to brand. To write such a link, run it from your own API route, or from a
  workflow that your shop registers under its own ID and that runs `create-link` or `batch-links` itself (a nested run
  is not checked). Workflows that capture or refund a PayPal payment (`capture-payment-workflow`,
  `refund-payment-workflow`, `refund-payments-workflow`, `refund-captured-payments-workflow`,
  `refund-payment-and-recreate-payment-session`, `process-payment-workflow`, `mark-payment-collection-as-paid` and
  `refund-payment-of-canceled-order`) also answer 400:
  `The workflow <id> can capture or refund a PayPal payment without the plugin's checks; use POST /admin/payments/:id/capture or POST /admin/payments/:id/refund (or POST /admin/payment-collections/:id/mark-as-paid) instead`.
  The four workflows of the payment link (`create-payment-link`, `start-payment-link-pay-pal-session`,
  `complete-payment-link`, `abandon-payment-link-payment`) answer 400
  `The workflow <id> belongs to the payment link; use the routes of the payment link instead`. The check goes by ID
  only: a workflow that your shop or another plugin registers under its own ID is not refused, even if it runs one of
  these.
- `DELETE /admin/payment-collections/:id` waits until a running completion of the collection ends and answers 400
  `paypal_payment_held` while PayPal holds money for a PayPal session that has started a charge, for example after a
  lost answer to a capture; otherwise the payment would stay at PayPal without an order.
- `POST /admin/payment-links` answers 404 for a draft order, and a link page of a draft order answers 404: deleting a
  draft order unlinks its payment collections without a check. Convert the draft order first.
- `POST /store/payment-collections/:id/payment-sessions` answers 400 for a collection with a payment link, whatever the
  provider, and for PayPal on an order collection without link. Other providers can pay order collections without link
  through the store API, as in plain Medusa; once you create a link for such a collection, that route is closed for it.
  `POST /admin/payment-links` deletes such sessions that hold no money yet (`pending`, `requires_more`) through Medusa,
  so their provider cancels them, and answers 409 without a link while one holds or may already hold money
  (`pending_authorization`, `authorized`, `captured`) ([Payment links](admin.md#payment-links)).
- Medusa's store routes that change a cart (`POST /store/carts/:id`, `POST /store/carts/:id/line-items` and the like)
  wait at most about 2 s for the cart lock (`acquireLockStep` with `timeout: 2`, `update-cart.js` and `add-to-cart.js`
  in 2.24.1 and 2.25.0) and then answer 500 `An unknown error occurred.`; the log shows
  `Failed to acquire lock for key "cart_…"`. Completing the cart holds that lock while it reads the PayPal order and
  captures, so a change sent during a completion that takes longer fails this way. Measured with 2 s per PayPal call
  (completion about 4.2 s) on Medusa 2.24.1 and 2.25.0: with in-memory locking 19 of 20 changes sent during the
  completion answered 500, with Postgres locking 2 of 16; with the system provider the completion took under 0.6 s and
  no change answered 500. Two changes of the same cart at once never failed, with or without a PayPal session (also with
  a session that started a charge, whose check reads PayPal under the cart lock: the second change waits for it in the
  plugin's check, up to 30 s). The storefront should not change a cart while it completes it, and retry a change that
  answers 500 after it reloads the cart.
- Before every locked order change, the plugin deletes PayPal payment sessions that are not authorized from open
  collections of the order.
- Store responses with an order lose the payment-link token (`metadata.payment_link_token` of a payment collection),
  including the order list and the response of cart completion ([Checkout](storefront.md#checkout)).
- The widget for open payments offers a PayPal link for the open collection of any order, whatever the provider.
- PayPal access comes from the single provider entry. Several shops with different configuration in one process do not
  work.

The plugin's own admin routes: [Admin API of the plugin](reference.md#admin-api-of-the-plugin).
