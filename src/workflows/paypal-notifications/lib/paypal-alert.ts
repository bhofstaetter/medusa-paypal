import type { CreateNotificationDTO } from '@medusajs/framework/types';

import type { PayPalAlert } from '../../../providers/paypal/client';
import { messagesOf, type NotificationLocale } from './locale';

const MAIL_KINDS = new Set([
  'capture-without-order',
  'payment-pending-without-order',
  'payment-not-recorded',
  'canceled-order-not-refunded',
  'capture-after-cancel',
  'capture-missing-at-paypal',
  'capture-not-recorded',
  'capture-without-order-transaction',
  'refund-missing-at-paypal',
  'authorization-lost-at-paypal',
  'authorization-lost-at-paypal-payment-link',
  'authorization-without-session',
  'money-for-deleted-session',
  'void-failed',
  'receiving-limit-exceeded',
  'payment-link-declined',
  'canceled-order-authorization-open',
  'authorization-without-order',
  'authorization-uncaptured',
  'authorization-uncaptured-payment-link',
  'authorization-expiring',
  'authorization-expiring-payment-link',
  'authorization-void-disabled',
  'transaction-search-not-permitted',
  'capture-without-session',
  'webhook-events-missing',
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.REFUND.FAILED',
  'CUSTOMER.DISPUTE.CREATED',
]);

const OPEN_AMOUNT_KINDS = new Set([
  'refund-missing-at-paypal',
  'canceled-order-not-refunded',
  'refund-not-recorded',
  'capture-after-cancel',
]);

function textOf({ kind, reference, ids, amount }: PayPalAlert, locale: NotificationLocale) {
  const messages = messagesOf(locale);
  const meanings: Record<string, string[] | undefined> = messages.meanings;
  const lines = [
    ...(meanings[kind] ?? [messages.fallbackMeaning]),
    '',
    `${messages.labels.event}: ${kind}`,
    `${messages.labels.reference}: ${reference}`,
  ];
  if (amount?.value) {
    const label = OPEN_AMOUNT_KINDS.has(kind) ? messages.labels.openAmount : messages.labels.amount;
    lines.push(`${label}: ${amount.value} ${amount.currency_code ?? ''}`.trim());
  }
  for (const [name, id] of Object.entries(ids)) {
    if (id) {
      lines.push(`${name}: ${id}`);
    }
  }
  return lines.join('\n');
}

export const alertGoesToMail = (kind: string) => MAIL_KINDS.has(kind);

export function paypalAlertNotificationsOf(
  alert: PayPalAlert,
  alertEmail: string | undefined,
  locale: NotificationLocale,
): CreateNotificationDTO[] {
  const title = messagesOf(locale).alertTitle(alert.kind);
  const text = textOf(alert, locale);
  const caseOf = OPEN_AMOUNT_KINDS.has(alert.kind) ? `${alert.reference}:${alert.amount?.value}` : alert.reference;
  const keyOf = (channel: string) => `paypal-alert:${alert.kind}:${caseOf}:${channel}`;
  const feed: CreateNotificationDTO = {
    to: '',
    channel: 'feed',
    template: 'admin-ui',
    idempotency_key: keyOf('feed'),
    data: { title, description: text },
  };
  if (!alertEmail || !alertGoesToMail(alert.kind)) {
    return [feed];
  }
  const mail: CreateNotificationDTO = {
    to: alertEmail,
    channel: 'email',
    template: 'paypal-alert',
    idempotency_key: keyOf('email'),
    data: {
      subject: title,
      text,
      locale,
      kind: alert.kind,
      reference: alert.reference,
      ids: alert.ids,
      amount: alert.amount ?? null,
    },
  };
  return [feed, mail];
}
