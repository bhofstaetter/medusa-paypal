import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';

export async function sendOrderConfirmation(container: MedusaContainer, orderId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'order',
    fields: ['id', 'display_id', 'email'],
    filters: { id: orderId },
  });
  const order = data[0];
  if (!order?.email) return;
  // Derselbe Schlüssel in beiden Subscribern: Medusa überspringt eine gesendete Notification und wiederholt eine gescheiterte
  await container.resolve(Modules.NOTIFICATION).createNotifications([
    {
      to: order.email,
      channel: 'email',
      template: 'order-confirmation',
      idempotency_key: `order-placed:${order.id}`,
      data: { subject: `Bestellbestätigung #${order.display_id}`, text: 'Vielen Dank für Ihre Bestellung.' },
    },
  ]);
}
