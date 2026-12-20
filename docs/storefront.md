# Storefront

For developers who build the storefront side: the checkout with the `PayPalPayment` component and the payment link page
`/pay/<id>`. It lists the store routes, their responses and what the page should do with each. Payment collection,
payment session, PayPal order and order are explained in [Terms](admin.md#terms).

## Before you start

- **Cart:** finish it before you create the payment session: items, email, shipping address and shipping method. Medusa
  completes a cart without a shipping method only if no item needs shipping. After the buyer approves, total and
  shipping address must not change ([What the backend checks](#what-the-backend-checks)).
- **Cart changes after the payment session:** when the cart total or its currency changes, Medusa deletes the cart's
  payment sessions, also the PayPal one. Create a new payment session before you show the buttons again.
- **Cart ID:** the storefront keeps it. The examples read it from the cookie `cart_id`; that is the storefront's choice.
- **Environment:** `MEDUSA_BACKEND_URL`, `MEDUSA_PUBLISHABLE_KEY` and `PAYPAL_CLIENT_ID`
  ([template](setup.md#env-templates)).
- **Build:** `@bhofstaetter/medusa-paypal/storefront` is an ES module only (`"type": "module"`, export conditions
  `types` and `default`). The component uses React hooks, and the built file has no `"use client"` directive. A
  framework that needs this directive for client components needs a file of your own that has it and renders
  `PayPalPayment`.
- **Language:** send `locale` in the body of create or update cart. The order takes it over, and the payment link mail
  uses it ([Languages](setup.md#languages)):

```ts
await medusa().store.cart.update(cartId, { locale: 'de-DE' });
```

## Basics

- The storefront talks to Medusa's store API with the header `x-publishable-api-key`, as usual. The Medusa JS SDK sets
  it.
- The PayPal-related calls need no secret: the publishable key, the cart ID and, on the payment link page, the link's
  token. Neither the plugin's store routes nor the cart and payment-collection routes used here need a customer login.
  So the calls can run in the browser; then the backend's `projectConfig.http.storeCors` (`STORE_CORS` in Medusa's
  starter) must contain the storefront's origin. The examples run them on the storefront server with TanStack Start
  server functions; any server endpoint works.
- All store API amounts (`amount`, `total`) are decimals in the major currency unit, not cents. 12.50 € is `12.5`.
- Errors come as JSON `{ "type": "<Medusa error type>", "message": "…" }`, some with an extra `code`. The Medusa JS SDK
  passes on only status and `message`, so the examples evaluate status and text.

## Component `PayPalPayment`

`PayPalPayment` loads the PayPal JS SDK with client ID, currency and intent, and shows every button PayPal offers the
buyer (for example PayPal, SEPA direct debit, card); all of them pay the order the backend created. A capture can end
`PENDING`: the plugin places the order once PayPal confirms the payment ([Admin](admin.md)). The browser never creates
the PayPal order: `start` returns the order ID that the backend created with the payment session. Import it from
`@bhofstaetter/medusa-paypal/storefront`. The component needs no particular router.

| Prop                      | Type                             | Required | Called or used                                                        |
| ------------------------- | -------------------------------- | -------- | --------------------------------------------------------------------- |
| `clientId`                | `string`                         | yes      | Public client ID                                                      |
| `currencyCode`            | `string`                         | yes      | Currency of the order, in any case; the component upper-cases it      |
| `start`                   | see below                        | yes      | To start a payment; see below                                         |
| `onSessionUnavailable`    | `() => void`                     | yes      | After `start` returned `null`                                         |
| `onApprove`               | see below                        | yes      | After the buyer approved; see below                                   |
| `onCompletionUnconfirmed` | `() => void`                     | yes      | When `onApprove` throws or rejects: outcome unclear, do not pay again |
| `onError`                 | `({ retry, restart }) => void`   | yes      | When the PayPal buttons report an error                               |
| `onCancel`                | `() => void`                     | no       | Passed to the PayPal buttons as their `onCancel`                      |
| `onRetryClick`            | `() => void`                     | no       | When the buyer clicks the retry button, before `start` runs again     |
| `onRestart`               | `() => void \| Promise<void>`    | no       | At the start of `restart()`; see below                                |
| `messages`                | `Partial<PayPalPaymentMessages>` | no       | Replaces the component's texts; see below                             |

- `start` has the type
  `() => Promise<{ paypalOrderId: string; intent: 'AUTHORIZE' | 'CAPTURE'; disableFunding?: string[] } | null>`.
  - `disableFunding` is `disable_funding` of the payment data. The component passes it to the PayPal JS SDK, which then
    shows no button for these funding sources. The backend sets it from the provider option `disable_funding`
    ([Setup](setup.md#provider-options)); the payment data has no `disable_funding` without the option.
  - `null` means no payment is possible. The component then calls `onSessionUnavailable` and keeps showing its loading
    text. Replace the component with your own message.
  - If `start` throws, the component shows an error with a retry button.
  - Keep `start` stable with `useCallback`. Every new function starts a new payment.
- `onApprove` has the type `({ paypalOrderId, fundingSource, retry, restart }) => Promise<void>`. It never runs twice at
  the same time. `fundingSource` is the button the buyer clicked as the PayPal JS SDK names it (`paypal`, `card`,
  `sepa`, …), or `undefined`. Send it with the completion (below) so the admin shows it.
- `retry()` calls `start` again.
- `restart()` first calls `onRestart` and waits for it, then calls `start` again. In `onRestart`, reload the cart or
  order data of the page, for example `router.invalidate()` with TanStack Router. If `onRestart` throws or rejects, the
  restart still goes on. Without `onRestart`, `restart()` only calls `start` again.
- If the PayPal JS SDK does not load, the component shows an error text (`messages.scriptFailed`). No callback runs.
- While `onApprove` runs, the component shows `messages.completingPayment` instead of the buttons. Until `start` has
  returned a session it shows `messages.loading`. If `start` throws, it shows `messages.startFailed` and a button with
  `messages.retry`.
- The component's five texts are English. Replace any of them with `messages`, a partial object with the keys
  `completingPayment`, `loading`, `startFailed`, `retry` and `scriptFailed`. The full German set is exported as
  `PAYPAL_PAYMENT_MESSAGES_DE` (type `PayPalPaymentMessages`):
  `<PayPalPayment messages={PAYPAL_PAYMENT_MESSAGES_DE} … />`.
- You cannot pass further SDK options such as locale or style; payment methods come from the backend (`disableFunding`
  above). The component sets no locale.
- The component renders unstyled elements: its texts as `<p>`, errors as `<p role="alert">`, the retry button as
  `<button type="button">`, without a wrapping element. It takes no `className` or `style`; style it through the
  surrounding element.

## Checkout

1. **Create the payment session:** `POST /store/payment-collections/:id/payment-sessions` with
   `{ provider_id: 'pp_paypal_paypal' }`. `:id` is the cart's `payment_collection.id`. A cart without one gets it from
   `POST /store/payment-collections` with `{ cart_id }`, which returns the cart's collection and creates it if needed.
   The JS SDK's `store.payment.initiatePaymentSession(cart, …)` does both, as the example does. The backend drops any
   `data` you send. In the response, find the session with `provider_id === 'pp_paypal_paypal'`; there is at most one
   per provider. Return `data.paypal_order_id`, `data.intent` and, if present, `data.disable_funding` from `start`;
   `data.approve_url` is returned too if present ([Checkout by redirect](#checkout-by-redirect)). If the answer is 400
   with `code: 'paypal_payment_held'` (`PayPal already holds a payment for this cart …`) or
   `code: 'payment_session_already_paid'` (the provider's
   `… this payment cannot be replaced while PayPal holds the money; do not pay again`, when a capture lands during the
   replacement), return `null` and show that [PayPal holds money](#paypal-holds-money). The example matches the codes.
2. **After approval:** `POST /store/carts/:id/complete`, with body `{ paypal_funding_source: fundingSource }`. The JS
   SDK's `store.cart.complete` sends no body; use `client.fetch` as the example does. The plugin stores the value as
   `funding_source` in the PayPal payment data if it is 1 to 20 lower-case letters or digits, and ignores it otherwise.
   It is the buyer's claim, shown to staff only; the plugin decides nothing on it.
3. **On a decline,** read the state of the PayPal payment session: `GET /store/carts/:id` with `fields` =
   `payment_collection.payment_sessions.provider_id`, `….status`, `….data`. The example has the full paths. `status` is
   Medusa's session status; `data.status` is the status of the PayPal order.

Responses of `POST /store/carts/:id/complete`:

| Response                                                     | Meaning                                | Storefront does                         |
| ------------------------------------------------------------ | -------------------------------------- | --------------------------------------- |
| 200 `type: 'order'`                                          | Order created                          | Go to the order page                    |
| 200 `type: 'cart'`                                           | Payment not authorized, no order       | Treat as declined, see below            |
| 400 `Not enough stock available …`                           | Sold out                               | Let the buyer change the cart           |
| 400 `… does not match the cart total …`                      | Amount or currency changed after start | Notice, `restart()`                     |
| 400 `… the shipping address changed after PayPal approval …` | Address changed after approval         | Notice, `restart()`                     |
| other 400, 422                                               | Declined                               | Read the session, see below             |
| network error, 409, 500                                      | Outcome unclear                        | Retry once, then throw from `onApprove` |

- **Sold out or changed:** read the session first, as for a decline. If PayPal holds money, follow
  [PayPal holds money](#paypal-holds-money) instead of the row.
- **Declined: read the session.**
  - `data.paypal_order_id` differs from the approved one: the payment was restarted in another window. Show a notice;
    nothing was charged.
  - `status` is `authorized` or `captured`, or `status` is `pending` and `data.status` is none of `CREATED`, `SAVED`,
    `APPROVED`, `PAYER_ACTION_REQUIRED`: PayPal holds money or has not completed the payment yet (`PENDING`). Show the
    `onCompletionUnconfirmed` text: do not pay again.
  - `status` is `pending` and `data` has the key `payment_requested_at` (v0.3.0 left it as `null`): the backend asked
    PayPal for the money. PayPal may have taken it. Show the `onCompletionUnconfirmed` text as well. The backend never
    removes the key, so every 400 (sold out, cart changed) gets this answer while the session stays `pending`, also
    after PayPal answered with a `PENDING` capture.
  - After a shipping address change, every completion is refused before it reaches PayPal, as long as the address
    differs from the approved one. The change went through only because PayPal held no money at that moment
    ([PayPal holds money](#paypal-holds-money)). In the example a marked session answers this 400 with
    `onCompletionUnconfirmed`: the buyer contacts the shop and does not pay again. The shop looks for the buyer's
    transaction in PayPal ([Money taken, but no order](troubleshooting.md#money-taken-but-no-order)). If PayPal holds
    nothing, the buyer reloads the checkout page, which starts a new payment. The backend replaces the marked session
    only after PayPal shows no money for it, and answers `PayPal already holds a payment for this cart …` otherwise (or
    the provider's `… this payment cannot be replaced while PayPal holds the money; do not pay again`, when a capture
    lands during the replacement; the example answers both with `paymentHeld`). If a capture whose answer was lost still
    lands at PayPal after the change, no order follows: the webhook makes Medusa authorize and capture the session first
    (it ends `captured`), then its completion of the cart is refused the same way. Reconciliation reports it as
    `capture-without-order` (`COMPLETED` capture) or `payment-pending-without-order` (`PENDING` capture) in the hourly
    run after it is more than 1 hour old, so within 1 to 2 hours; refund it in PayPal
    ([Money taken, but no order](troubleshooting.md#money-taken-but-no-order)).
  - Otherwise PayPal declined and nothing was charged. Show a notice and call `restart()`.
- **Outcome unclear.** Retry the completion once inside `onApprove` (the example's `completeWithOneRetry`); if that
  fails too, throw from `onApprove`. The component then calls `onCompletionUnconfirmed`.

An order that a webhook creates later does not appear by itself; the backend offers no polling. In the example, the
checkout page shows the order on the next load if the cart was completed in the meantime. A second `complete` on a
completed cart creates nothing and returns its order. While the first completion still runs, a second one waits up to 30
seconds for it. Otherwise the buyer learns about the order from the order confirmation.

Store responses of the cart and order routes (`/store/carts*`, `/store/orders*`) have no `payment_link_token` in the
`metadata` of their payment collections.

### PayPal holds money

Do not let the buyer pay again or change the cart. Medusa places the order when PayPal's webhook confirms the payment.

While the cart is not completed and PayPal holds money for it, the backend refuses these routes with 400
`PayPal already holds a payment for this cart …` (`code: 'paypal_payment_held'`). PayPal holds money if the first
capture of the PayPal order is `PENDING`, `COMPLETED` or `PARTIALLY_REFUNDED`, or, without a capture, an authorization
is `PENDING`. A capture that is `DECLINED` or `REFUNDED`, and an authorization that is `CREATED`, `DENIED` or `VOIDED`,
let the change through. For an open authorization (`CREATED`), the provider voids it if Medusa then deletes the payment
session. The routes:

- `POST /store/carts/:id`, `POST /store/carts/:id/line-items`, `POST` and `DELETE /store/carts/:id/line-items/:line_id`
- `POST` and `DELETE /store/carts/:id/promotions`
- `POST /store/carts/:id/shipping-methods`, `POST /store/carts/:id/taxes`, `POST /store/carts/:id/customer`
- `POST /store/payment-collections/:id/payment-sessions`

The backend asks PayPal live, but only if the stored PayPal status of the session is past payment, or if
`data.payment_requested_at` is set. Before the provider authorizes or captures, it sets `data.payment_requested_at` on
the session, and never clears it. If PayPal's answer is lost (completion fails with 500, the session stays `pending`
with the `data.status` from before the payment, such as `PAYER_ACTION_REQUIRED`), the next change asks PayPal. If PayPal
holds no money, the change goes through. Once a session carries the mark, every later cart change asks PayPal once under
the cart lock, also after a declined card, and fails with 500 while PayPal does not answer: the plugin accepts this so
that money that lands after a check is still found. Changes before the buyer has approved cost no PayPal call. If PayPal
does not answer within 5 s, the route fails with 500 and nothing is changed.

Between this check and Medusa's deletion of the old session the provider asks PayPal again. If a capture lands in
between, the route answers 400
`PayPal order <id> holds capture <id> (<status>); this payment cannot be replaced while PayPal holds the money; do not pay again`
(`code: 'payment_session_already_paid'`; `authorization` instead of `capture` for a held authorization). If PayPal does
not answer that second read, the route answers 500 `Could not delete all payment sessions` (Medusa's text, no code).
Either way the session stays and no second one is created. A cart change keeps its cart as it was. Medusa raises the
payment collection's amount for the change and keeps it after the refusal (measured: 110 to 210 after adding an item);
the plugin sets it back to the cart total before the route answers. If PayPal's webhook takes the cart lock in the
milliseconds between Medusa's refusal and this reset, Medusa records the payment against the raised amount: its payment
collection stays `partially_authorized` until a later capture or refund on it. No money is missing. If the reset fails,
or the cart lock stays taken for 2 s (as long as Medusa's cart routes wait for it), the server logs
`[paypal] payment collection amount of cart <id> not set back to the cart total: <error>`.

### What the backend checks

- Amount, items and shipping address of the PayPal order come from the cart in the backend, never from the browser.
- The shipping address goes to PayPal as a fixed address if it is complete and within PayPal's length limits. For AR,
  BR, CN, CA, IN, ID, JP, MX, TH and US, complete includes the state. Otherwise the order goes without an address. Each
  capture reports in `seller_protection` whether PayPal's Seller Protection applies; its policy decides the rest. In the
  sandbox, captures of orders without an address were `ELIGIBLE` too.
- Items go to PayPal only if they add up exactly to the total. Each item has its title, cut to 127 characters (UTF-16
  units), its quantity and its unit price. The breakdown has item total, shipping, tax (if the cart has a tax total) and
  discount. Otherwise the PayPal order has only the total, without items and breakdown.
- Before the order is created, the plugin checks amount, currency and shipping address against the state at payment
  start. Only then does the provider capture or authorize.

### Checkout example

TanStack Start, minimal and type-checked, shipped in `examples/storefront`. Its texts for buyers are German: the notice
texts in `PayPalCheckout.tsx`, `PayPalRedirect.tsx`, `PaymentLink.tsx` and the routes, the button label, and
`PAYPAL_PAYMENT_MESSAGES_DE` for the component. `medusa.ts` throws `<name> fehlt` ("missing") for a missing variable.
Replace them with your shop's texts.

- [`checkout.ts`](../examples/storefront/checkout.ts): server functions that create the session, complete the cart and
  evaluate responses
- [`PayPalCheckout.tsx`](../examples/storefront/PayPalCheckout.tsx): component with notice texts
- [`routes/checkout.tsx`](../examples/storefront/routes/checkout.tsx): mounting, client ID from the storefront server
- [`medusa.ts`](../examples/storefront/medusa.ts): the Medusa JS SDK

## Checkout by redirect

Use it if you do not want the PayPal buttons on your page: the buyer leaves for PayPal and comes back to your shop.

Set `return_url` and `cancel_url` in the provider options, both absolute http or https URLs
([Setup](setup.md#provider-options)). Then every new PayPal order carries them, and the payment session's data has
`approve_url`, PayPal's link for the buyer. The plugin puts it into the data only if its scheme is `https:`. Check it
again before you send the browser there: parse it with `new URL()` and redirect only if `protocol` is `https:`;
otherwise show an error. The example's `checkout.ts` does this with `z.url({ protocol: /^https$/ })`: another value
makes `startPayPalPayment` throw, and `PayPalRedirect.tsx` shows its error text instead of redirecting.

1. Create the payment session as in [Checkout](#checkout) and send the browser to `data.approve_url`. Without the
   options there is no `approve_url`.
2. After approval PayPal sends the browser to `return_url` with `token=<PayPal order id>` and `PayerID=<id>` in the
   query. Read them with a URL parser.
3. On that page, compare `token` with `data.paypal_order_id` of the cart's PayPal payment session. If they differ,
   complete nothing, also not for a cart that is completed already or has no PayPal payment session: the buyer approved
   another payment than the cart's current one (the example answers `sessionReplaced`). Otherwise run the same
   completion as `onApprove` of the buttons: `POST /store/carts/:id/complete`.
4. If the buyer cancels, PayPal sends the browser to `cancel_url` with `token=<PayPal order id>` appended. The PayPal
   order stays `PAYER_ACTION_REQUIRED` (measured in the sandbox), and nothing is charged: the backend authorizes or
   captures only on completion or after PayPal's approval webhook. Point `cancel_url` at your checkout page.

The outcomes of the completion are the same as in [Checkout](#checkout), including
[PayPal holds money](#paypal-holds-money). Medusa completes the cart itself when PayPal's approval webhook arrives, so
the return page can find a cart that is already completed; read its order as at checkout.

If the buyer comes back in another browser or without the cart cookie, the return page finds no cart, or another cart
whose session holds another PayPal order. The approval webhook still places the order: in the sandbox 10 to 12 seconds
after approval, with one capture. Tell the buyer not to pay again; the example's return page does.

What the plugin sends and checks:

- The plugin requires both URLs, or neither.
- The order carries `user_action: PAY_NOW`, PayPal's "Pay Now" flow instead of "Continue". The sandbox's German button
  then reads "Zahlen".
- The plugin refuses a `#`, user info such as `https://shop.example@evil.example/`, and schemes other than http and
  https ([Setup](setup.md#provider-options)). The sandbox accepted that user-info URL and sent the buyer to
  `evil.example`.

The `token` of the return is never trusted for money. The backend authorizes or captures the PayPal order stored in the
payment session, never the one from the URL. The example compares the token with the session before it completes
anything (`completePayPalCheckout`). The URLs are fixed backend config; the store API drops the `data` a client sends
with the payment session, so neither the URLs nor `approve_url` can come from the client, and there is no open redirect.

Limits:

- Payment links keep the buttons; the payment-link route does not return `approve_url`. The buttons never reach the
  return page: PayPal's popup, or the JS SDK's overlay when the popup is blocked, closes after approval and calls
  `onApprove` (measured in the sandbox). Neither the plugin nor `PayPalPayment` turns on PayPal's App Switch to its
  mobile app (`appSwitchWhenAvailable` on the buttons,
  [PayPal docs](https://developer.paypal.com/studio/checkout/standard/integrate)).
- There is one return and cancel URL per backend, not per storefront or sales channel.

### Redirect example

In `examples/storefront`, next to the buttons of the [Checkout example](#checkout-example):

- [`PayPalRedirect.tsx`](../examples/storefront/PayPalRedirect.tsx): button that starts the session and sends the
  browser to `approve_url`. If Back restores the checkout from the browser's cache, it reloads the page.
- [`routes/paypal/return.tsx`](../examples/storefront/routes/paypal/return.tsx): the return page; it completes the cart
  and shows the outcome, also to a buyer whose cart cookie is missing
- [`checkout.ts`](../examples/storefront/checkout.ts): `startPayPalPayment` also returns `approveUrl`
- [`routes/checkout.tsx`](../examples/storefront/routes/checkout.tsx): shows the redirect button only once the session
  of the buttons has `approve_url`; without `return_url` and `cancel_url` the buyer would not come back from PayPal

## Payment link page

The backend builds payment links in a fixed form: `<STOREFRONT_URL>/pay/<payment_collection_id>#token=<token>`. The
storefront must have this page, or links lead nowhere.

The payment link mail uses the language of the order ([Before you start](#before-you-start)). Without it, or for a
language the plugin does not ship, the mail uses `SHOP_NOTIFICATION_LOCALE`.

The token is 32 random bytes in base64url. The backend stores it as plain text in `metadata.payment_link_token` of the
payment collection and compares it in constant time. How long it is valid: [Payment links](admin.md#payment-links).

The token is in the URL fragment, which the browser never sends to a server. So:

- Read the token **in the browser**. Do not server-render this route.
- Send the token only in a header or body, never in a URL. Medusa's request log records URLs with query, and a token
  only in the query counts as missing.

| Method and path                          | Input                                    | Success                                             |
| ---------------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| `GET /store/payment-links/:id`           | header `x-payment-link-token`            | 200 `{ payment_link: { … } }`                       |
| `POST /store/payment-links/:id/paypal`   | body `{ token }`, nothing else           | 200 `{ paypal_order_id, intent, disable_funding? }` |
| `POST /store/payment-links/:id/complete` | body `{ token, paypal_funding_source? }` | 200 `{ status: 'paid' }`                            |

- `payment_link` contains `order_display_id`, `currency_code`, `amount`, `status` and
  `items: [{ id, title, quantity, total }]`.
- `status` is `open` (payable), `paid` or `partially_paid`. In manual-capture mode, `paid` means authorized.
  [Partially paid](admin.md#payment-links) needs manual handling.
- `/paypal` reuses an open PayPal order for the open amount or creates a new one. `disable_funding` comes only with the
  provider option; pass it to `start` as `disableFunding`.
- Both POST routes answer 400 if the body has other fields.
- All three routes answer 404 `Payment link not found` for a wrong or missing token and for an unknown or canceled
  collection.

What the page does with each response:

| Response                                                                       | Meaning           | Page does                                      |
| ------------------------------------------------------------------------------ | ----------------- | ---------------------------------------------- |
| GET 200, `status` `open`                                                       | Payable           | Show items, open amount and PayPal buttons     |
| GET 200, `status` `paid`                                                       | Already paid      | "This payment has already been received."      |
| GET 200, `status` `partially_paid`                                             | Partially paid    | "Partially paid, please contact us."           |
| 404 (all routes)                                                               | Invalid link      | "Not found" page                               |
| 409 `payment_link_conflict`, text `… is partially paid …`                      | Partially paid    | As above, offer reload                         |
| 409 `payment_link_conflict`, other text                                        | Already paid      | As above, offer reload                         |
| 409 `payment_link_busy`                                                        | Another call runs | "Being processed, please wait.", offer reload  |
| paypal: other error                                                            | Not started       | Throw from `start`: the component offers retry |
| complete 200                                                                   | Paid              | Say thank you                                  |
| complete 422                                                                   | Nothing charged   | Notice, `restart()`                            |
| complete 400, such as `PayPal did not confirm the payment; it is not paid yet` | Outcome unclear   | See below                                      |
| complete: network error, 500                                                   | Outcome unclear   | Throw from `onApprove`, see below              |

- The 409 conflicts come with `code` and `type: 'conflict'`. The JS SDK passes on only status and text, so evaluate the
  text. The other `payment_link_conflict` texts are `… is not open for payment …` and
  `… has already completed the payment …`.
- `payment_link_busy` comes with the text `… is being processed by another request …`, with Medusa's in-memory locking
  and with Redis alike.
- complete 400 also comes with Medusa's `Session: … was not authorized with the provider.` while PayPal has not
  confirmed the payment.
- complete 422 comes with one of `PayPal declined the payment; start a new payment`,
  `No PayPal payment was started for this payment link` or
  `The PayPal payment does not match the open amount; start a new payment`.
- Outcome unclear: tell the buyer not to pay again and that you will get in touch. Do not poll. A later reload shows the
  state through GET.

### Payment link example

TanStack Start, minimal and type-checked, shipped in `examples/storefront`:

- [`payment-link.ts`](../examples/storefront/payment-link.ts): server functions
- [`PaymentLink.tsx`](../examples/storefront/PaymentLink.tsx): states and payment
- [`routes/pay/$id.tsx`](../examples/storefront/routes/pay/$id.tsx): route without server rendering, token from the
  fragment
