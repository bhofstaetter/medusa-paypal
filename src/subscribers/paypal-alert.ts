import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';

import { PAYPAL_ALERT_EVENT } from '../providers/paypal/client';
import type { PayPalAlert } from '../providers/paypal/client';
import { notifyPayPalAlert } from '../workflows/paypal-notifications';

export default async function paypalAlertSubscriber({ event, container }: SubscriberArgs<PayPalAlert>) {
  await notifyPayPalAlert(container, event.data, process.env);
}

export const config: SubscriberConfig = { event: PAYPAL_ALERT_EVENT };
