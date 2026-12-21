import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';
import { PaymentEvents } from '@medusajs/framework/utils';

import { findUncanceledOrderIdByCheckoutPayment, sendOrderConfirmation } from '../lib/order-confirmation';

export default async function paymentCapturedSubscriber({ event, container }: SubscriberArgs<{ id: string }>) {
  // Auffangnetz, falls order.placed nie kam: docs/setup.md#order-confirmation
  const orderId = await findUncanceledOrderIdByCheckoutPayment(container, event.data.id);
  if (orderId) await sendOrderConfirmation(container, orderId);
}

export const config: SubscriberConfig = { event: PaymentEvents.CAPTURED };
