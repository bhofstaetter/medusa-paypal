import type {
  CreateNotificationDTO,
  INotificationModuleService,
  Logger,
  MedusaContainer,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { PayPalAlert } from '../../providers/paypal/client';
import { paymentLinkOfCollection } from '../payment-links';
import { notificationLocaleOf, type NotificationLocale } from './lib/locale';
import { paymentLinkNotificationOf } from './lib/payment-link';
import { alertGoesToMail, paypalAlertNotificationsOf } from './lib/paypal-alert';

type Env = Record<string, string | undefined>;

const Recipient = z.object({ email: z.string().nullish() }).optional();
const OrderOfLink = z.object({
  display_id: z.union([z.number(), z.string()]).nullable(),
  email: z.string(),
  currency_code: z.string(),
  locale: z.string().nullish(),
});

let unsupportedLocaleWarned = false;

function shopLocaleOf(container: MedusaContainer, env: Env): NotificationLocale {
  const tag = env['SHOP_NOTIFICATION_LOCALE'];
  const locale = notificationLocaleOf(tag);
  if (!locale && tag?.trim() && !unsupportedLocaleWarned) {
    unsupportedLocaleWarned = true;
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .warn(`[shop] SHOP_NOTIFICATION_LOCALE "${tag}" is not supported (de, en), notifications go out in English`);
  }
  return locale ?? 'en';
}

const send = (container: MedusaContainer, notifications: CreateNotificationDTO[]) =>
  container.resolve<INotificationModuleService>(Modules.NOTIFICATION).createNotifications(notifications);

export async function notifyPayPalAlert(container: MedusaContainer, alert: PayPalAlert, env: Env) {
  const alertEmail = env['SHOP_ALERT_EMAIL']?.trim() || undefined;
  if (alertGoesToMail(alert.kind) && !alertEmail) {
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .warn(`[shop] SHOP_ALERT_EMAIL is not set, PayPal alert ${alert.kind} ${alert.reference} only goes to the feed`);
  }
  await send(container, paypalAlertNotificationsOf(alert, alertEmail, shopLocaleOf(container, env)));
}

export async function notifyPaymentLinkCreated(
  container: MedusaContainer,
  link: { order_id: string; payment_collection_id: string },
  env: Env,
) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const { data } = await query.graph({
    entity: 'order',
    fields: ['display_id', 'email', 'currency_code', 'locale'],
    filters: { id: link.order_id },
  });
  const row: unknown = data[0];
  if (!Recipient.parse(row)?.email) {
    return;
  }
  const order = OrderOfLink.parse(row);
  const { url, amount } = await paymentLinkOfCollection(query, link.payment_collection_id, env['STOREFRONT_URL']);
  await send(container, [
    paymentLinkNotificationOf(
      {
        amount,
        collectionId: link.payment_collection_id,
        currencyCode: order.currency_code,
        displayId: order.display_id,
        email: order.email,
        url,
      },
      notificationLocaleOf(order.locale) ?? shopLocaleOf(container, env),
    ),
  ]);
}
