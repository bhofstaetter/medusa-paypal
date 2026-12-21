import { it } from 'vitest';

import { recordScenario } from './record';
import { requiredEnv } from './required-env';

type Order = { purchase_units?: { custom_id?: string }[] };
type DisputeEvent = { resource?: { dispute_id?: string } };

// A dispute needs the buyer to open it in PayPal's resolution center, which no API does: open one by hand on a captured
// order of the plugin, then record that order and the CUSTOMER.DISPUTE.CREATED event PayPal sent for it.
it.skipIf(!process.env['PAYPAL_DISPUTED_ORDER_ID'])('dispute-hold', async () => {
  const orderId = requiredEnv('PAYPAL_DISPUTED_ORDER_ID');
  const eventId = requiredEnv('PAYPAL_DISPUTE_EVENT_ID');
  await recordScenario('dispute-hold', async ({ client, step, quietly, alias }) => {
    const order = await quietly(() => client.request<Order>('get order', 'GET', `/v2/checkout/orders/${orderId}`));
    const sessionId = order.purchase_units?.[0]?.custom_id;
    if (sessionId) {
      alias(sessionId, 'payses_1');
    }
    const event = await quietly(() =>
      client.request<DisputeEvent>('get webhook event', 'GET', `/v1/notifications/webhooks-events/${eventId}`),
    );
    const disputeId = event.resource?.dispute_id;
    if (disputeId) {
      alias(disputeId, 'PP-D-1');
    }
    await step('get order after dispute', () => client.request('get order', 'GET', `/v2/checkout/orders/${orderId}`));
    await step('event CUSTOMER.DISPUTE.CREATED', () =>
      client.request('get webhook event', 'GET', `/v1/notifications/webhooks-events/${eventId}`),
    );
  });
});
