import type { CreateNotificationDTO } from '@medusajs/framework/types';

import { messagesOf, type NotificationLocale } from './locale';
import { formatMoney } from './money';

export function paymentLinkNotificationOf(
  link: {
    amount: number;
    collectionId: string;
    currencyCode: string;
    displayId: number | string | null;
    email: string;
    url: string;
  },
  locale: NotificationLocale,
): CreateNotificationDTO {
  const messages = messagesOf(locale);
  return {
    to: link.email,
    channel: 'email',
    template: 'payment-link',
    idempotency_key: `payment-link:${link.collectionId}:${link.amount}`,
    data: {
      subject: messages.paymentLinkSubject(link.displayId),
      text: messages.paymentLinkText(link.displayId, formatMoney(link.amount, link.currencyCode, locale), link.url),
      locale,
      display_id: link.displayId,
      amount: link.amount,
      currency_code: link.currencyCode,
      url: link.url,
    },
  };
}
