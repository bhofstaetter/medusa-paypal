import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { PayPalUnit, orderFieldsOf } from '../../lib/types';
import { recordScenario } from './record';
import { requiredEnv } from './required-env';

type DisputeEvent = { resource?: { dispute_id?: string } };

const DisputedOrder = orderFieldsOf(z.unknown(), z.unknown(), { custom_id: PayPalUnit.custom_id });
const DisputeEvent = z.looseObject({
  resource: z.looseObject({ dispute_id: z.string().exactOptional() }).exactOptional(),
}) satisfies z.ZodType<DisputeEvent>;

// Opening a dispute by API needs the scope DISPUTE_CREATE, which only PayPal can enable: docs/contributing.md
it.skipIf(!process.env['PAYPAL_DISPUTED_ORDER_ID'])('dispute-hold', async () => {
  const orderId = requiredEnv('PAYPAL_DISPUTED_ORDER_ID');
  const eventId = requiredEnv('PAYPAL_DISPUTE_EVENT_ID');
  await recordScenario('dispute-hold', async ({ client, step, quietly, alias }) => {
    const order = await quietly(() =>
      client.request('get order', 'GET', `/v2/checkout/orders/${orderId}`, { schema: DisputedOrder }),
    );
    const sessionId = order.purchase_units?.[0]?.custom_id;
    if (typeof sessionId === 'string') {
      alias(sessionId, 'payses_1');
    }
    const event = await quietly(() =>
      client.request('get webhook event', 'GET', `/v1/notifications/webhooks-events/${eventId}`, {
        schema: DisputeEvent,
      }),
    );
    const disputeId = event.resource?.dispute_id;
    if (disputeId) {
      alias(disputeId, 'PP-D-1');
    }
    await step('get order after dispute', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${orderId}`, { schema: z.unknown() }),
    );
    await step('event CUSTOMER.DISPUTE.CREATED', () =>
      client.request('get webhook event', 'GET', `/v1/notifications/webhooks-events/${eventId}`, {
        schema: z.unknown(),
      }),
    );
  });
});
