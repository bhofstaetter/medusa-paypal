import { it } from 'vitest';

import { recordScenario } from './record';

// Events the sandbox cannot produce for an order of ours (chargebacks, disputes, declined or pending captures, failed
// refunds): PayPal's simulator returns its sample event. Sent to example.com, so no shop receives them.
const SIMULATED = [
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.CAPTURE.PENDING',
  'PAYMENT.REFUND.PENDING',
  'PAYMENT.REFUND.FAILED',
  'CUSTOMER.DISPUTE.CREATED',
  'CUSTOMER.DISPUTE.UPDATED',
  'RISK.DISPUTE.CREATED',
];

it('webhook-events-simulated', async () => {
  await recordScenario(
    'webhook-events-simulated',
    async ({ client, step }) => {
      for (const event_type of SIMULATED) {
        // oxlint-disable-next-line no-await-in-loop -- one recording, steps in order
        await step(event_type, () =>
          client.request('simulate event', 'POST', '/v1/notifications/simulate-event', {
            body: {
              url: 'https://example.com/paypal-webhook',
              event_type,
              // The simulator has v2 samples only for captures; the other events exist in one version
              ...(event_type.startsWith('PAYMENT.CAPTURE.') ? { resource_version: '2.0' } : {}),
            },
          }),
        );
      }
    },
    { keepTimes: true },
  );
});
