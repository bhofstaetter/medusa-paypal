import type { CartDTO, MedusaContainer, OrderDTO } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules, OrderStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type OrderRow = Pick<OrderDTO, 'id'> & { [K in 'display_id' | 'email']?: OrderDTO[K] | null | undefined };

const Order = z.object({
  id: z.string(),
  display_id: z.number().nullish(),
  email: z.string().nullish(),
}) satisfies z.ZodType<OrderRow>;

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

export async function findUncanceledOrderIdByCheckoutPayment(container: MedusaContainer, paymentId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'payment',
    fields: ['payment_collection.cart.id', 'payment_collection.order.id', 'payment_collection.order.status'],
    filters: { id: paymentId },
  });
  const collection = z.array(Payment).parse(data)[0]?.payment_collection;
  const order = collection?.order;
  if (!order || !collection.cart || order.status === OrderStatus.CANCELED) return undefined;
  return order.id;
}

export async function sendOrderConfirmation(container: MedusaContainer, orderId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'order',
    fields: ['id', 'display_id', 'email'],
    filters: { id: orderId },
  });
  const order = z.array(Order).parse(data)[0];
  if (!order?.email) return;
  // Same key in both subscribers, Medusa skips a sent one and retries a failed one: docs/setup.md#order-confirmation
  await container.resolve(Modules.NOTIFICATION).createNotifications([
    {
      to: order.email,
      channel: 'email',
      template: 'order-confirmation',
      idempotency_key: `order-placed:${order.id}`,
      data: { subject: `Order confirmation #${order.display_id}`, text: 'Thank you for your order.' },
    },
  ]);
}
