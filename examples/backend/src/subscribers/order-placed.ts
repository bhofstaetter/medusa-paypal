import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';
import { OrderWorkflowEvents } from '@medusajs/framework/utils';

import { sendOrderConfirmation } from '../lib/order-confirmation';

export default async function orderPlacedSubscriber({ event, container }: SubscriberArgs<{ id: string }>) {
  await sendOrderConfirmation(container, event.data.id);
}

export const config: SubscriberConfig = { event: OrderWorkflowEvents.PLACED };
