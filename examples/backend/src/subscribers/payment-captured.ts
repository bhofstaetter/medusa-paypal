import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';
import { ContainerRegistrationKeys, PaymentEvents } from '@medusajs/framework/utils';

import { sendOrderConfirmation } from '../lib/order-confirmation';

export default async function paymentCapturedSubscriber({ event, container }: SubscriberArgs<{ id: string }>) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'payment',
    fields: ['payment_collection.cart.id', 'payment_collection.order.id', 'payment_collection.order.status'],
    filters: { id: event.data.id },
  });
  const collection = data[0]?.payment_collection;
  const order = collection?.order;
  // Auffangnetz, falls order.placed nie kam: docs/setup.md#order-confirmation
  if (!order || !collection.cart || order.status === 'canceled') return;
  await sendOrderConfirmation(container, order.id);
}

export const config: SubscriberConfig = { event: PaymentEvents.CAPTURED };
