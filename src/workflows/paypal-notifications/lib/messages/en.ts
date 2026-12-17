import type { NotificationMessages } from './de';

const refusedCaptureAdvice =
  'What to do: do not ship. Without an order for the payment, let the buyer pay again. For a payment link (additional payment, its own payment collection on the order), do not cancel the order, as that also refunds the paid main payment; let the buyer pay again through the link while the additional payment is open, otherwise settle the open amount with the buyer directly. For an order from the checkout, cancel the order and let the buyer order again.';

export const enMessages = {
  alertTitle: (kind) => `PayPal alert: ${kind}`,
  fallbackMeaning: 'PayPal reports an event; check the details in the PayPal dashboard.',
  labels: { event: 'Event', reference: 'Reference', amount: 'Amount', openAmount: 'Open amount' },
  paymentLinkSubject: (displayId) => `Payment for your order #${displayId}`,
  paymentLinkText: (displayId, amount, url) =>
    `A payment for your order #${displayId} is still open.\n\nOpen amount: ${amount}\n\nPlease pay here:\n${url}`,
  meanings: {
    'receiving-limit-exceeded': [
      "PayPal declined a payment because the receiving limit of the shop's PayPal account is reached; further PayPal payments fail as well until the limit is lifted.",
      'What to do: lift the limit in the PayPal account (check the messages and the verification in the PayPal account); check whether the order was created anyway; otherwise contact the buyer.',
    ],
    'payment-link-declined': [
      'PayPal declined the payment through a payment link; no money was taken, the additional payment stays open.',
      'What to do: do not cancel the order, as that also refunds the paid main payment; the buyer can pay again through the same link, otherwise contact the buyer.',
    ],
    'money-for-deleted-session': [
      'PayPal holds money for a payment session that is deleted in Medusa; there is no order.',
      'What to do: resending the webhook does not help; refund the capture in PayPal or void the authorization, and inform the buyer.',
    ],
    'approval-for-deleted-session': [
      'A buyer approved a PayPal payment for a payment session that is deleted in Medusa (for example in an older checkout window); no money was taken, PayPal lets the approval expire.',
      'What to do: nothing, unless the buyer gets in touch; if they do, tell them that nothing was charged and let them order again.',
    ],
    'capture-without-order': [
      'PayPal captured money, but there is no order for it.',
      'What to do: in PayPal, resend the webhook PAYMENT.CAPTURE.COMPLETED for this payment; if no order is created after that, refund the capture in PayPal and inform the buyer.',
    ],
    'payment-pending-without-order': [
      'PayPal is still reviewing the payment (PENDING), and there is no order for it yet.',
      'What to do: do not refund; look up the reason in the PayPal account and accept the payment there if needed. If a capture completes and the order is missing, resend the webhook PAYMENT.CAPTURE.COMPLETED; otherwise the reconciliation reports it as capture-without-order within a few hours. If an authorization is CREATED and the order is missing, the reconciliation voids it within a few hours (with PAYPAL_RECONCILIATION_AUTO_VOID=false it reports authorization-void-disabled instead); let the buyer order again.',
    ],
    'payment-not-recorded': [
      'PayPal holds money for an order, but Medusa has not recorded the payment.',
      'What to do: do not refund, the order exists; in PayPal, resend the webhook PAYMENT.CAPTURE.COMPLETED or PAYMENT.AUTHORIZATION.CREATED for this payment, then Medusa records it.',
    ],
    'canceled-order-not-refunded': [
      'The order is canceled, but the PayPal payment was not refunded.',
      'What to do: refund the open amount in PayPal; the reconciliation then records the refund in Medusa.',
    ],
    'capture-after-cancel': [
      'PayPal captured money although the payment is canceled in Medusa.',
      'What to do: refund the open amount of the capture in PayPal and inform the buyer; if it is still PENDING, deny it in PayPal where PayPal offers that, otherwise wait until it completes and then refund it.',
    ],
    'capture-missing-at-paypal': [
      'Medusa lists the payment as captured, but there is no capture at PayPal.',
      'What to do: check the transaction in PayPal and do not ship as long as there is no completed capture there.',
    ],
    'capture-not-recorded': [
      'PayPal captured money, but Medusa has not recorded the capture.',
      'What to do: start the capture in the admin; Medusa then records the existing PayPal capture, PayPal does not capture again.',
    ],
    'capture-without-order-transaction': [
      'PayPal captured money and Medusa recorded the capture on the payment, but not on the order: the order lists the captured amount as open; for an order from the checkout, Paid shows 0 and the order confirmation is missing. This happens when the backend crashes while completing the order, or when a payment link was paid before the order was completed and the webhook PAYMENT.CAPTURE.COMPLETED did not arrive afterwards.',
      'What to do: do not refund, do not cancel the order and do not create a new payment link; the money is with the shop. First check in the admin whether the order is shown as paid by now (PayPal retries webhooks for up to 3 days); then there is nothing to do. Otherwise, in PayPal, resend the webhook PAYMENT.CAPTURE.COMPLETED for the capture_id below; Medusa then records the capture on the order and emits payment.captured; an order confirmation only goes out if the backend sends a mail on this event (no mail for a payment link). If that does not work, start the capture of the payment (payment_id below) through the admin API with POST /admin/payments/<payment_id>/capture without an amount; PayPal does not capture again, Medusa records the capture and emits payment.captured (order confirmation as above). If the order is still shown as open after that, check the webhook configuration in PayPal.',
    ],
    'refund-missing-at-paypal': [
      'Medusa lists a refund that is missing at PayPal.',
      'What to do: first check in PayPal whether the capture already has a replacement refund (the same failure can also be reported as PAYMENT.REFUND.FAILED), and compare the refunds for the capture_id in PayPal with those recorded in Medusa. Refund only what is still missing in PayPal after that, and do it there, not in the admin: Medusa has already recorded the refund.',
    ],
    'authorization-lost-at-paypal': [
      'The authorization was voided or denied at PayPal (VOIDED or DENIED), but Medusa lists it as open.',
      'What to do: do not ship; cancel the order and let the buyer order again.',
    ],
    'authorization-lost-at-paypal-payment-link': [
      'The authorization of an additional payment through a payment link was voided or denied at PayPal (VOIDED or DENIED), but Medusa lists it as open: the open amount is not paid, the hold at PayPal has ended.',
      'What to do: do not cancel the order, as that also refunds the paid main payment. In the admin, on the order, choose "Abandon link payment" at the payment link; the server first checks with PayPal again that no money is held any more, voids only this payment and makes the order editable again. Then create a new payment link. If the button is missing or the action is refused (for example for a failed or pending capture), check the payment in PayPal and resolve it there; still do not cancel the order.',
    ],
    'authorization-without-session': [
      "PayPal holds an authorization (CREATED) whose payment session this shop's database does not know. It can belong to another shop or app on the same PayPal account, so the reconciliation does not void it; the buyer's money stays on hold until it is voided or expires after 29 days.",
      'What to do: check whether another shop, app or test setup uses the same PayPal account and owns it (custom_field below). If none does, void it in PayPal (Activity → Void) and let the buyer order again if needed.',
    ],
    'void-failed': [
      "Medusa tried to void a PayPal authorization (order canceled or order completion aborted), but PayPal did not confirm the void; the buyer's money stays on hold. For a canceled order, the reconciliation retries on its own after 1 hour if the case is unambiguous and PAYPAL_RECONCILIATION_AUTO_VOID is not set to false; otherwise it reports it as canceled-order-authorization-open.",
      "What to do: void the authorization (authorization_id below) in PayPal (Activity → Void), do not capture it; if it is already shown as voided there, there is nothing to do. Exception: if the payment (payment_id below) is shown as authorized in the admin on an order that is not canceled (order completion done later, or payment link), do not void anything. The search of the order list in the admin finds the order by the buyer's email from the PayPal transaction, otherwise by date and amount; on the order, the Payment section shows the last 7 characters of the payment_id, the full id on hover.",
    ],
    'canceled-order-authorization-open': [
      "The order is canceled, but the PayPal authorization is not; the buyer's money stays on hold, and Medusa still lists the payment as not canceled. The reconciliation did not release the authorization itself (the case was not unambiguous, or the automatic void is switched off with PAYPAL_RECONCILIATION_AUTO_VOID=false).",
      'What to do: if PayPal does not show a capture for it yet, void the authorization (authorization_id below) in PayPal (Activity → Void), do not capture it, not in the admin either; if PayPal already shows a capture, refund that capture in PayPal instead. After that, the reconciliation no longer reports the case.',
    ],
    'authorization-without-order': [
      'The buyer approved the PayPal payment, but the order was not created; the reconciliation voided the authorization, no money was taken.',
      'What to do: there is nothing to refund. Contact the buyer and let them order again; PayPal shows their email and the amount on the transaction for the authorization_id below.',
    ],
    'authorization-uncaptured': [
      "The authorization is not captured yet; PayPal's 3-day honor period ends soon.",
      'What to do: start the capture in the admin or cancel the order.',
    ],
    'authorization-uncaptured-payment-link': [
      "The authorization of an additional payment through a payment link is not captured yet; PayPal's 3-day honor period ends soon.",
      'What to do: start the capture in the admin; do not cancel the order, as that also refunds the paid main payment. If the capture fails because the authorization has expired, in the admin, on the order, choose "Abandon link payment" at the payment link and then create a new payment link.',
    ],
    'transaction-search-not-permitted': [
      'PayPal refuses Transaction Search to the REST app of the shop. The reconciliation needs it: without it, changes at PayPal whose webhook is lost, such as refunds, voids and captures made directly in PayPal, are found only by its weekly check.',
      'What to do: in the PayPal developer dashboard, open the REST app whose client ID the shop uses, enable "Transaction Search" under its features and save. PayPal can take a few hours to apply it. This alert comes again every day until the reconciliation can use Transaction Search.',
    ],
    'capture-without-session': [
      "PayPal took money (or is still reviewing it, PENDING) for a payment session this shop's database does not know. It can belong to another shop or app on the same PayPal account, so the reconciliation changes nothing.",
      'What to do: check whether another shop, app or test setup uses the same PayPal account and has an order for it (custom_field below). If none does, find the buyer in PayPal and refund the payment there, or create the order by hand.',
    ],
    'webhook-events-missing': [
      'The PayPal webhook of the shop does not send all events the plugin needs (missing below). Changes at PayPal such as refunds or voids made in PayPal then reach the shop only through the hourly reconciliation, hours later.',
      'What to do: in the PayPal developer dashboard, open the REST app whose client ID the shop uses, edit its webhook and tick the missing events. This alert comes again every day until they are added.',
    ],
    'authorization-void-disabled': [
      "A PayPal authorization exists without an order. The automatic void is switched off with PAYPAL_RECONCILIATION_AUTO_VOID=false, so the reconciliation voided nothing; the buyer's money stays on hold.",
      'What to do: decide yourself. If the order is missing, for example after a database restore, create the order again or contact the buyer, and capture the authorization (authorization_id below) before it expires after 29 days; if it is no longer wanted, void it in PayPal (Activity → Void). Once the variable is removed, the reconciliation voids such authorizations on its own again.',
    ],
    'authorization-expiring': [
      'The authorization is not captured yet and expires for good in less than 24 hours; after that the money can no longer be captured and the buyer has to pay again.',
      'What to do: last chance, start the capture in the admin now; if the order is no longer wanted, cancel it.',
    ],
    'authorization-expiring-payment-link': [
      'The authorization of an additional payment through a payment link is not captured yet and expires for good in less than 24 hours; after that the money can no longer be captured and the buyer has to pay again through a new payment link.',
      'What to do: last chance, start the capture in the admin now; do not cancel the order, as that also refunds the paid main payment. If the capture fails because the authorization has expired, in the admin, on the order, choose "Abandon link payment" at the payment link and then create a new payment link.',
    ],
    'refund-not-recorded': [
      'A refund at PayPal could not be fully recorded in Medusa.',
      'What to do: do not refund in the admin, that pays out again through PayPal; compare the refunds for the capture_id in PayPal with those recorded in Medusa. Only if Medusa lists less refunded than PayPal, record the missing refund through the admin API: POST /admin/payments/<payment_id>/refund (payment_id below) with idempotency_key paypal-refund:<refund id> and exactly its amount as amount in the main currency unit (4.5 = €4.50); PayPal does not refund again. If Medusa refuses and names a smaller amount not covered by refunds that failed at PayPal, send exactly that amount. If Medusa reports that the key already exists with a different amount, repeat the call with a suffix such as paypal-refund:<refund id>:2.',
    ],
    'PAYMENT.CAPTURE.PENDING': [
      'PayPal is still reviewing a capture (PENDING); the money is not with the shop yet.',
      'What to do: do not refund; look up the reason in the PayPal account and accept the payment there if needed. If PayPal completes the capture and Medusa does not record it, resend the webhook PAYMENT.CAPTURE.COMPLETED for this payment or, if the order exists, start the capture in the admin.',
    ],
    'PAYMENT.CAPTURE.REVERSED': [
      'PayPal reversed a capture (reversal); the money is no longer with the shop.',
      'What to do: do not refund in the admin, that pays out again; stop the shipment, mark the order with a note and handle the case in PayPal.',
    ],
    'PAYMENT.CAPTURE.DENIED': ['PayPal denied the capture; no money was captured.', refusedCaptureAdvice],
    'PAYMENT.CAPTURE.DECLINED': ['The capture was declined; no money was captured.', refusedCaptureAdvice],
    'CUSTOMER.DISPUTE.CREATED': [
      'A buyer opened a dispute at PayPal; PayPal can hold the money until it is resolved.',
      'What to do: do not ship what has not been shipped yet. Respond to the case in the PayPal account in time, otherwise PayPal can decide in favor of the buyer, and add the proof of shipment. Until it is resolved, neither cancel the order (that refunds) nor refund in the admin; handle the case in PayPal and mark the order with a note.',
    ],
    'PAYMENT.REFUND.FAILED': [
      'A refund failed at PayPal; the buyer has not received their money.',
      'What to do: first check in PayPal whether the capture already has a replacement refund (the same failure can also be reported as refund-missing-at-paypal). If there is none and the refund is listed in the order in Medusa, start it again in PayPal, not in the admin: Medusa has recorded it. If it is not listed there, Medusa discarded it as failed; refund again in the admin if needed.',
    ],
  },
} satisfies NotificationMessages;
