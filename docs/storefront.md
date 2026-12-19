# Storefront

For developers who build the storefront side: the checkout with the `PayPalPayment` component and the payment link page
`/pay/<id>`. It lists the store routes, their responses and what the page should do with each.

## Before you start

- **Cart:** finish it before you create the payment session: items, email, shipping address and shipping method. Medusa
  completes a cart without a shipping method only if no item needs shipping. After the buyer approves, total and
  shipping address must not change ([What the backend checks](#what-the-backend-checks)).
- **Cart ID:** the storefront keeps it. The examples read it from the cookie `cart_id`; that is the storefront's choice.
- **Environment:** `MEDUSA_BACKEND_URL`, `MEDUSA_PUBLISHABLE_KEY` and `PAYPAL_CLIENT_ID`
  ([template](setup.md#env-templates)).
- **Language:** send `locale` in the body of create or update cart. The order takes it over, and the payment link mail
  uses it ([Languages](setup.md#languages)):

```ts
await medusa().store.cart.update(cartId, { locale: 'de-DE' });
```

## Basics

- The storefront talks to Medusa's store API with the header `x-publishable-api-key`, as usual. The Medusa JS SDK sets
  it.
- Run the PayPal-related calls on the storefront server. They need the publishable key and the cart ID, and they
  evaluate error texts. The examples use TanStack Start server functions; any server endpoint works.
- All store API amounts (`amount`, `total`) are decimals in the major currency unit, not cents. 12.50 € is `12.5`.
- Errors come as JSON `{ "type": "<Medusa error type>", "message": "…" }`, some with an extra `code`. The Medusa JS SDK
  passes on only status and `message`, so the examples evaluate status and text.

## Component `PayPalPayment`

`PayPalPayment` loads the PayPal JS SDK with client ID, currency and intent, and shows every button PayPal offers the
buyer (for example PayPal, SEPA direct debit, card); all of them pay the order the server created. Bank methods such as
SEPA can end in a `PENDING` capture: the plugin places the order once PayPal confirms the payment ([Admin](admin.md)).
The browser never creates the PayPal order: `start` returns the order ID that the server created with the payment
session. Import it from `@bhofstaetter/medusa-paypal/storefront`. The component needs no particular router.

| Prop                      | Required | Called or used                                                       |
| ------------------------- | -------- | -------------------------------------------------------------------- |
| `clientId`                | yes      | Public client ID                                                     |
| `currencyCode`            | yes      | Currency of the order                                                |
| `start`                   | yes      | To start a payment; see below                                        |
| `onSessionUnavailable`    | yes      | After `start` returned `null`                                        |
| `onApprove`               | yes      | After the buyer approved; see below                                  |
| `onCompletionUnconfirmed` | yes      | When `onApprove` throws: outcome unclear, do not pay again           |
| `onError`                 | yes      | `({ retry, restart }) => void` on button errors                      |
| `onCancel`                | no       | `() => void` when the buyer closed the PayPal window                 |
| `onRetryClick`            | no       | `() => void` before the retry button restarts the payment            |
| `onRestart`               | no       | `() => void \| Promise<void>` at the start of `restart()`; see below |
| `messages`                | no       | Replaces the component's texts; see below                            |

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
- The component's five texts are English. Replace any of them with `messages`, a partial object with the keys
  `completingPayment`, `loading`, `startFailed`, `retry` and `scriptFailed`. The full German set is exported as
  `PAYPAL_PAYMENT_MESSAGES_DE` (type `PayPalPaymentMessages`):
  `<PayPalPayment messages={PAYPAL_PAYMENT_MESSAGES_DE} … />`.
- You cannot pass further SDK options such as locale or style; payment methods come from the backend (`disableFunding`
  above). The component sets no locale; PayPal chooses the language of its buttons.

## Checkout

1. **Create the payment session:** `POST /store/payment-collections/:id/payment-sessions` with
   `{ provider_id: 'pp_paypal_paypal' }`. In the JS SDK: `store.payment.initiatePaymentSession(cart, …)`. The backend
   drops any `data` you send. In the response, find the session with `provider_id === 'pp_paypal_paypal'`; there is at
   most one per provider. Return `data.paypal_order_id`, `data.intent` and, if present, `data.disable_funding` from
   `start`; `data.approve_url` is returned too if present ([Checkout by redirect](#checkout-by-redirect)). If the answer
   is 400 `PayPal already holds a payment for this cart …`, return `null` and show that
   [PayPal holds money](#paypal-holds-money).
2. **After approval:** `POST /store/carts/:id/complete`, with body `{ paypal_funding_source: fundingSource }`. The JS
   SDK's `store.cart.complete` sends no body; use `client.fetch` as the example does. The plugin stores the value as
   `funding_source` in the PayPal payment data if it is 1 to 20 lower-case letters or digits, and ignores it otherwise.
   It is the buyer's claim, shown to staff only; the plugin decides nothing on it. Neither PayPal's order nor its
   webhooks tell which button was used.
3. **On a decline,** read the state of the PayPal payment session: `GET /store/carts/:id` with `fields` =
   `payment_collection.payment_sessions.provider_id`, `….status`, `….data`. The example has the full paths. `status` is
   Medusa's session status; `data.status` is the status of the PayPal order.

Responses of `POST /store/carts/:id/complete`:

| Response                                                   | Meaning                                | Storefront does               |
| ---------------------------------------------------------- | -------------------------------------- | ----------------------------- |
| 200 `type: 'order'`                                        | Order created                          | Go to the order page          |
| 200 `type: 'cart'`                                         | Medusa completed without an order      | Treat as declined, see below  |
| 400 `Not enough stock available …`                         | Sold out                               | Let the buyer change the cart |
| 400 `… does not match the cart total`                      | Amount or currency changed after start | Notice, `restart()`           |
| 400 `… the shipping address changed after PayPal approval` | Address changed after approval         | Notice, `restart()`           |
| other 400, 422                                             | Declined                               | Read the session, see below   |
| network error, 409, 500                                    | Outcome unclear                        | Retry once, then throw        |

- **Sold out or changed:** read the session first, as for a decline. If PayPal holds money, follow
  [PayPal holds money](#paypal-holds-money) instead of the row.
- **Declined: read the session.**
  - `data.paypal_order_id` differs from the approved one: the payment was restarted in another window. Show a notice;
    nothing was charged.
  - `status` is `authorized` or `captured`, or `status` is `pending` and `data.status` is none of `CREATED`, `SAVED`,
    `APPROVED`, `PAYER_ACTION_REQUIRED`: PayPal holds money or is still reviewing it (`PENDING`). Show the
    `onCompletionUnconfirmed` text: do not pay again.
  - `status` is `pending` and `data.payment_requested_at` is set (not `null`): the backend asked PayPal for the money
    and PayPal's answer is not recorded yet. PayPal may have taken it. Show the `onCompletionUnconfirmed` text as well.
  - Otherwise PayPal declined and nothing was charged. Show a notice and call `restart()`.
- **Outcome unclear.** After throwing, the component calls `onCompletionUnconfirmed`.

An order that a webhook creates later does not appear by itself; the backend offers no polling. In the example, the
checkout page shows the order on the next load if the cart was completed in the meantime. A second `complete` on a
completed cart creates nothing and returns its order. It answers 409 while the completion is still running. Otherwise
the buyer learns about the order from the order confirmation.

Store responses that contain an order have no `payment_link_token` in the `metadata` of their payment collections. This
applies to `GET /store/orders`, `GET /store/orders/:id`, `POST /store/orders/:id/transfer/*` and
`POST /store/carts/:id/complete`.

### PayPal holds money

Do not let the buyer pay again or change the cart. Medusa places the order when PayPal's webhook confirms the payment.

While the cart is not completed and PayPal holds money for it, the backend refuses these routes with 400
`PayPal already holds a payment for this cart …` (`code: 'paypal_payment_held'`):

- `POST /store/carts/:id`, `POST /store/carts/:id/line-items`, `POST` and `DELETE /store/carts/:id/line-items/:line_id`
- `POST` and `DELETE /store/carts/:id/promotions`
- `POST /store/carts/:id/shipping-methods`, `POST /store/carts/:id/taxes`, `POST /store/carts/:id/customer`
- `POST /store/payment-collections/:id/payment-sessions`

The backend asks PayPal live, but only if the stored PayPal status of the session is past payment, or if the backend
asked PayPal for the money and has no answer recorded. Before the provider authorizes or captures, it sets
`data.payment_requested_at` on the session. If PayPal's answer is lost (completion fails with 500, the session stays
`pending` with `data.status` `APPROVED` or `CREATED`), the next change asks PayPal. If PayPal holds no money, the change
goes through and the backend sets `payment_requested_at` to `null`, so later changes ask PayPal nothing again. Changes
before the buyer has approved cost no PayPal call. If PayPal does not answer within 5 s, the route fails with 500 and
nothing is changed.

### What the backend checks

- Amount, items and shipping address of the PayPal order come from the cart on the server, never from the browser.
- The shipping address goes to PayPal as a fixed address if it is complete and within PayPal's length limits. For AR,
  BR, CN, CA, IN, ID, JP, MX, TH and US, complete includes the state. Otherwise the order goes without an address.
  Without a shipping address in the PayPal order, PayPal's seller protection for physical goods does not apply.
- Items go to PayPal only if they add up exactly to the total.
- Before the order is created, the plugin checks amount, currency and shipping address against the state at payment
  start. Only then does the provider capture or authorize.

### Checkout example

TanStack Start, minimal and type-checked, shipped in `examples/storefront`:

- [`checkout.ts`](../examples/storefront/checkout.ts): server functions that create the session, complete the cart and
  evaluate responses
- [`PayPalCheckout.tsx`](../examples/storefront/PayPalCheckout.tsx): component with notice texts
- [`routes/checkout.tsx`](../examples/storefront/routes/checkout.tsx): mounting, client ID from the server
- [`medusa.ts`](../examples/storefront/medusa.ts): the Medusa JS SDK

## Checkout by redirect

Use it if you do not want the PayPal buttons on your page: the buyer leaves for PayPal and comes back to your shop.

Set `return_url` and `cancel_url` in the provider options, both absolute http or https URLs
([Setup](setup.md#provider-options)). Then every new PayPal order of a checkout carries them, and the payment session's
data has `approve_url`, PayPal's link for the buyer. The plugin hands it out only as an https URL; follow nothing else.

1. Create the payment session as in [Checkout](#checkout) and send the browser to `data.approve_url`. Without the
   options there is no `approve_url`.
2. After approval PayPal sends the browser to `return_url` and appends `token=<PayPal order id>&PayerID=<id>`, with `&`
   if the URL has a query already.
3. On that page, compare `token` with `data.paypal_order_id` of the cart's PayPal session. If they differ, complete
   nothing, also not for a cart that is completed already or has no PayPal session: the buyer approved another payment
   than the cart's current one (the example answers `sessionReplaced`). Otherwise run the same completion as `onApprove`
   of the buttons: `POST /store/carts/:id/complete`.
4. If the buyer cancels, PayPal sends the browser to `cancel_url` with `token=<PayPal order id>` appended. The PayPal
   order stays `PAYER_ACTION_REQUIRED` and nothing is taken. Point `cancel_url` at your checkout page.

The outcomes of the completion are the same as in [Checkout](#checkout), including
[PayPal holds money](#paypal-holds-money). Medusa completes the cart itself when PayPal's approval webhook arrives, so
the return page can find a cart that is already completed; read its order as at checkout.

If the buyer comes back in another browser or without the cart cookie, the return page finds no cart, or another cart
whose session holds another PayPal order. The approval webhook still places the order: in the sandbox 10 to 12 seconds
after approval, with one capture. Tell the buyer not to pay again; the example's return page does.

What PayPal showed in the sandbox:

- Without a return URL the buyer stays on PayPal's page after approval, and without a cancel URL there is no way back.
  That is why the plugin requires both.
- The order carries `user_action: PAY_NOW`, so PayPal's button reads "Pay Now" ("Zahlen" in German) instead of "Continue
  to review order".
- A `#` in `return_url` is useless: PayPal appends its query after the fragment. PayPal itself accepts URLs such as
  `javascript:` and `https://shop.example@evil.example/` (the buyer lands on `evil.example`), so the plugin checks the
  URLs ([Setup](setup.md#provider-options)).
- Opening the approve link again after approval shows PayPal's page again, without an error.

The `token` of the return is never trusted for money. The backend authorizes or captures the PayPal order stored in the
payment session, never the one from the URL. The example compares the token with the session before it completes
anything (`completePayPalCheckout`). The URLs are fixed backend config; the store API drops the `data` a client sends
with the payment session, so neither the URLs nor `approve_url` can come from the client, and there is no open redirect.

Limits:

- Payment links keep the buttons; the payment-link route does not return `approve_url`. The buttons never reach the
  return page: PayPal's popup, or the JS SDK's overlay when the popup is blocked, closes after approval and calls
  `onApprove` (measured in the sandbox). PayPal's App Switch to its mobile app could use `return_url`, but it is opt-in
  (`app_switch_preference` on the order and `appSwitchWhenAvailable` on the buttons,
  [PayPal docs](https://developer.paypal.com/studio/checkout/standard/customize/app-switch)), and neither the plugin nor
  `PayPalPayment` sets it.
- There is one return and cancel URL per backend, not per storefront or sales channel.

### Redirect example

In `examples/storefront`, next to the buttons of the [Checkout example](#checkout-example):

- [`PayPalRedirect.tsx`](../examples/storefront/PayPalRedirect.tsx): button that starts the session and sends the
  browser to `approve_url`
- [`routes/paypal/return.tsx`](../examples/storefront/routes/paypal/return.tsx): the return page; it completes the cart
  and shows the outcome, also to a buyer whose cart cookie is missing
- [`checkout.ts`](../examples/storefront/checkout.ts): `startPayPalPayment` also returns `approveUrl`

## Payment link page

The backend builds payment links in a fixed form: `<STOREFRONT_URL>/pay/<payment_collection_id>#token=<token>`. The
storefront must have this page, or links lead nowhere.

The payment link mail uses the language of the order ([Before you start](#before-you-start)). Without it, or for a
language the plugin does not ship, the mail uses `SHOP_NOTIFICATION_LOCALE`.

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

| Response                                                              | Meaning           | Page does                                      |
| --------------------------------------------------------------------- | ----------------- | ---------------------------------------------- |
| GET 200, `status` `open`                                              | Payable           | Show items, open amount and PayPal buttons     |
| GET 200, `status` `paid`                                              | Already paid      | "This payment has already been received."      |
| GET 200, `status` `partially_paid`                                    | Partially paid    | "Partially paid, please contact us."           |
| 404 (all routes)                                                      | Invalid link      | "Not found" page                               |
| 409 `payment_link_conflict`, text `… is partially paid …`             | Partially paid    | As above, offer reload                         |
| 409 `payment_link_conflict`, other text                               | Already paid      | As above, offer reload                         |
| 409 `payment_link_busy`                                               | Another call runs | "Being processed, please wait.", offer reload  |
| paypal: other error                                                   | Not started       | Throw from `start`: the component offers retry |
| complete 200                                                          | Paid              | Say thank you                                  |
| complete 422                                                          | Nothing charged   | Notice, `restart()`                            |
| complete 400 `PayPal did not confirm the payment; it is not paid yet` | Outcome unclear   | See below                                      |
| complete: network error, 500                                          | Outcome unclear   | Throw from `onApprove`, see below              |

- The 409 conflicts come with `code` and `type: 'conflict'`. The JS SDK passes on only the text, so evaluate it. The
  other `payment_link_conflict` texts are `… is not open for payment …` and `… has already completed the payment …`.
- `payment_link_busy` comes with the text `… is being processed by another request …`.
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
