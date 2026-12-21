import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';
import type { CartDTO, OrderDTO } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, OrderStatus, PaymentEvents } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { sendOrderConfirmation } from '../lib/order-confirmation';

type CapturedPayment = {
  payment_collection?:
    | {
        cart?: Pick<CartDTO, 'id'> | null | undefined;
        order?: (Pick<OrderDTO, 'id'> & { status?: OrderDTO['status'] | null | undefined }) | null | undefined;
      }
    | null
    | undefined;
};

const Payment = z.object({
  payment_collection: z
    .object({
      cart: z.object({ id: z.string() }).nullish(),
      order: z.object({ id: z.string(), status: z.enum(OrderStatus).nullish() }).nullish(),
    })
    .nullish(),
}) satisfies z.ZodType<CapturedPayment>;

export default async function paymentCapturedSubscriber({ event, container }: SubscriberArgs<{ id: string }>) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'payment',
    fields: ['payment_collection.cart.id', 'payment_collection.order.id', 'payment_collection.order.status'],
    filters: { id: event.data.id },
  });
  const collection = z.array(Payment).parse(data)[0]?.payment_collection;
  const order = collection?.order;
  // Auffangnetz, falls order.placed nie kam: docs/setup.md#order-confirmation
  if (!order || !collection.cart || order.status === OrderStatus.CANCELED) return;
  await sendOrderConfirmation(container, order.id);
}

export const config: SubscriberConfig = { event: PaymentEvents.CAPTURED };
