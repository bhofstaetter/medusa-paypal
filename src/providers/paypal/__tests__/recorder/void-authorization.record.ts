import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { PayPalOrder } from '../../lib/types';
import { voidAuthorization } from '../../lib/void-authorization';
import { recordEvents, recordScenario, sandboxService, settled } from './record';

// intent AUTHORIZE: the authorization is voided, as when Medusa cancels the payment
it('void-authorization', async () => {
  await recordScenario('void-authorization', async (scenario) => {
    const { client, sessionId, step, approve } = scenario;
    const since = new Date();
    const service = sandboxService({ auto_capture: false });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await approve(id);
    const orderPath = `/v2/checkout/orders/${id}`;
    const authorized = await step('authorize', () =>
      client.request('authorize order', 'POST', `${orderPath}/authorize`, {
        schema: PayPalOrder,
        requestId: `${session_id}-authorize`,
        representation: true,
      }),
    );
    const authorizationId = authorized.purchase_units?.[0]?.payments?.authorizations?.[0]?.id ?? '';
    const authorizationPath = `/v2/payments/authorizations/${authorizationId}`;
    await step('void', () => voidAuthorization(client, session_id, authorizationId));
    await step('get authorization voided', () =>
      client.request('get authorization', 'GET', authorizationPath, { schema: z.unknown() }),
    );
    await step('get order after void', () => client.request('get order', 'GET', orderPath, { schema: z.unknown() }));
    await step('void again', () =>
      settled(
        client.request('void', 'POST', `${authorizationPath}/void`, {
          schema: z.unknown(),
          requestId: `${session_id}-void-again`,
        }),
      ),
    );
    await step('capture voided', () =>
      settled(
        client.request('capture', 'POST', `${authorizationPath}/capture`, {
          schema: z.unknown(),
          body: { final_capture: true },
          requestId: `${session_id}-capture-${authorizationId}`,
          representation: true,
        }),
      ),
    );
    await recordEvents(scenario, [id, authorizationId], ['PAYMENT.AUTHORIZATION.VOIDED'], since);
  });
});
