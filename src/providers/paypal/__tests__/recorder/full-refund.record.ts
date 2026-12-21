import { randomBytes } from 'node:crypto';

import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { medusaRefundCustomIdOf } from '../../lib/refunds';
import { PayPalOrder } from '../../lib/types';
import { recordScenario, sandboxService, settled } from './record';

// intent AUTHORIZE: the whole captured amount is refunded in one refund, then PayPal's answer to a second refund
it('full-refund', async () => {
  await recordScenario('full-refund', async (scenario) => {
    const { client, sessionId, step, approve, alias } = scenario;
    const service = sandboxService({ auto_capture: false });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await approve(id);
    const orderPath = `/v2/checkout/orders/${id}`;
    const getOrder = () => client.request('get order', 'GET', orderPath, { schema: PayPalOrder });
    const authorized = await step('authorize', () =>
      client.request('authorize order', 'POST', `${orderPath}/authorize`, {
        schema: PayPalOrder,
        requestId: `${session_id}-authorize`,
        representation: true,
      }),
    );
    const authorizationId = authorized.purchase_units?.[0]?.payments?.authorizations?.[0]?.id ?? '';
    const captured = await step('capture', () =>
      client.request('capture', 'POST', `/v2/payments/authorizations/${authorizationId}/capture`, {
        schema: z.looseObject({ id: z.string() }),
        body: { final_capture: true },
        requestId: `${session_id}-capture`,
        representation: true,
      }),
    );
    await step('get order captured', getOrder);
    const refund = (name: string, key: string) => {
      const idempotencyKey = `ref_rec${randomBytes(6).toString('hex')}`;
      alias(idempotencyKey, key);
      return step(name, () =>
        settled(
          client.request('refund', 'POST', `/v2/payments/captures/${captured.id}/refund`, {
            schema: z.unknown(),
            body: {
              amount: { value: '10.50', currency_code: 'EUR' },
              custom_id: medusaRefundCustomIdOf(idempotencyKey),
            },
            requestId: `${session_id}-refund-${idempotencyKey}`,
            representation: true,
          }),
        ),
      );
    };
    await refund('refund in full', 'ref_1');
    await step('get capture refunded', () =>
      client.request('get capture', 'GET', `/v2/payments/captures/${captured.id}`, { schema: z.unknown() }),
    );
    await step('get order refunded', getOrder);
    await refund('refund again', 'ref_2');
  });
});
