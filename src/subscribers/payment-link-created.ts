import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';

import { PAYMENT_LINK_CREATED_EVENT } from '../workflows/payment-links';
import { notifyPaymentLinkCreated } from '../workflows/paypal-notifications';

export default async function paymentLinkCreatedSubscriber({
  event,
  container,
}: SubscriberArgs<{ order_id: string; payment_collection_id: string }>) {
  await notifyPaymentLinkCreated(container, event.data, process.env);
}

export const config: SubscriberConfig = { event: PAYMENT_LINK_CREATED_EVENT };
