import type { MedusaContainer, OrderDTO } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type OrderRow = Pick<OrderDTO, 'id'> & { [K in 'display_id' | 'email']?: OrderDTO[K] | null | undefined };

const Order = z.object({
  id: z.string(),
  display_id: z.number().nullish(),
  email: z.string().nullish(),
}) satisfies z.ZodType<OrderRow>;

export async function sendOrderConfirmation(container: MedusaContainer, orderId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'order',
    fields: ['id', 'display_id', 'email'],
    filters: { id: orderId },
  });
  const order = z.array(Order).parse(data)[0];
  if (!order?.email) return;
  // Same key in both subscribers: Medusa skips a notification that was sent and retries one that failed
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
