import { randomBytes } from 'node:crypto';

import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { medusaRefundCustomIdOf } from '../../lib/refunds';
import { PayPalOrder } from '../../lib/types';
import { recordScenario, sandboxService } from './record';

it('guest-card', async () => {
  await recordScenario('guest-card', async (scenario) => {
    const { client, sessionId, step, approveAsGuest, alias } = scenario;
    const service = sandboxService({ auto_capture: true });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await approveAsGuest(id);
    const orderPath = `/v2/checkout/orders/${id}`;
    const getOrder = () => client.request('get order', 'GET', orderPath, { schema: z.unknown() });
    await step('get order approved', getOrder);
    const captured = await step('capture order', () =>
      client.request('capture order', 'POST', `${orderPath}/capture`, {
        schema: PayPalOrder,
        requestId: `${session_id}-capture`,
        representation: true,
      }),
    );
    const captureId = z.string().parse(captured.purchase_units?.[0]?.payments?.captures?.[0]?.id);
    await step('get order captured', getOrder);
    const idempotencyKey = `ref_rec${randomBytes(6).toString('hex')}`;
    alias(idempotencyKey, 'ref_1');
    await step('refund', () =>
      client.request('refund', 'POST', `/v2/payments/captures/${captureId}/refund`, {
        schema: z.unknown(),
        body: { amount: { value: '3.00', currency_code: 'EUR' }, custom_id: medusaRefundCustomIdOf(idempotencyKey) },
        requestId: `${session_id}-refund-${idempotencyKey}`,
        representation: true,
      }),
    );
    await step('get order partially refunded', getOrder);
  });
});
