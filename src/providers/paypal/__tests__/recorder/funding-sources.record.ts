import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { PayPalOrder } from '../../lib/types';
import { recordScenario, sandboxService } from './record';

// What PayPal reports in payment_source for each way the buyer pays on its approval page. The German sandbox buyer
// is offered Pay Later ("Bezahlung nach 30 Tagen") in EUR, so no other country or currency is tried
const SOURCES = [
  { name: 'wallet bank', choose: '[data-testid^="BA-"][data-testid$="-funding-option"]', autoCapture: true },
  { name: 'wallet card', choose: '[data-testid^="CC-"][data-testid$="-funding-option"]', autoCapture: true },
  { name: 'pay later', choose: '[data-testid^="credit-offer-"]:not([disabled])', autoCapture: true },
  { name: 'pay later authorized', choose: '[data-testid^="credit-offer-"]:not([disabled])', autoCapture: false },
];

it('funding-sources', async () => {
  await recordScenario('funding-sources', async (scenario) => {
    const { client, sessionId, step, approve } = scenario;
    for (const source of SOURCES) {
      const service = sandboxService({ auto_capture: source.autoCapture });
      // oxlint-disable-next-line no-await-in-loop -- one buyer page and one recording, orders in sequence
      const { id } = await step(`${source.name} create order`, () =>
        service.initiatePayment({ amount: 60, currency_code: 'eur', data: { session_id: sessionId('payses_1') } }),
      );
      // oxlint-disable-next-line no-await-in-loop -- one buyer page and one recording, orders in sequence
      await approve(id, source.choose);
      const orderPath = `/v2/checkout/orders/${id}`;
      // oxlint-disable-next-line no-await-in-loop -- one buyer page and one recording, orders in sequence
      await step(`${source.name} get order approved`, () =>
        client.request('get order', 'GET', orderPath, { schema: z.unknown() }),
      );
      // oxlint-disable-next-line no-await-in-loop -- one buyer page and one recording, orders in sequence
      await step(`${source.name} ${source.autoCapture ? 'capture' : 'authorize'}`, () =>
        client.request('capture order', 'POST', `${orderPath}/${source.autoCapture ? 'capture' : 'authorize'}`, {
          schema: PayPalOrder,
          requestId: `${id}-pay`,
          representation: true,
        }),
      );
    }
  });
});
