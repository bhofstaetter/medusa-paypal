import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { PayPalOrder } from '../../lib/types';
import { recordEvents, recordScenario, sandboxService, settled } from './record';

// intent CAPTURE (auto_capture): approve and capture the order in one call
it('capture-order', async () => {
  await recordScenario('capture-order', async (scenario) => {
    const { client, sessionId, step, approve } = scenario;
    const since = new Date();
    const service = sandboxService({ auto_capture: true });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await approve(id);
    const orderPath = `/v2/checkout/orders/${id}`;
    await step('get order approved', () => client.request('get order', 'GET', orderPath, { schema: z.unknown() }));
    const capture = (name: string, mock?: string) =>
      step(
        name,
        () =>
          settled(
            client.request('authorize order', 'POST', `${orderPath}/capture`, {
              schema: PayPalOrder,
              requestId: `${session_id}-${name.replaceAll(' ', '-')}`,
              representation: true,
            }),
          ),
        mock ? { mockResponse: { mock_application_codes: mock } } : {},
      );
    await capture('capture order declined', 'INSTRUMENT_DECLINED');
    const captured = await capture('capture order');
    await capture('capture order again');
    await step('get order captured', () => client.request('get order', 'GET', orderPath, { schema: z.unknown() }));
    const captureId =
      captured instanceof Error ? '' : (captured.purchase_units?.[0]?.payments?.captures?.[0]?.id ?? '');
    await recordEvents(scenario, [id, captureId], ['CHECKOUT.ORDER.APPROVED', 'PAYMENT.CAPTURE.COMPLETED'], since);
  });
});
