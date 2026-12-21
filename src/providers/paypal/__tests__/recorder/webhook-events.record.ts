import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { checkWebhookSignature } from '../../lib/webhook-signature';
import { recordScenario } from './record';
import { requiredEnv } from './required-env';

const FORGED_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-a5cafa77',
  'paypal-transmission-id': '00000000-0000-0000-0000-000000000000',
  'paypal-transmission-sig': 'Zm9yZ2Vk',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
};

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
      const events: unknown[] = [];
      for (const event_type of SIMULATED) {
        events.push(
          // oxlint-disable-next-line no-await-in-loop -- one recording, steps in order
          await step(event_type, () =>
            client.request('simulate event', 'POST', '/v1/notifications/simulate-event', {
              schema: z.unknown(),
              body: {
                url: 'https://example.com/paypal-webhook',
                event_type,
                // The simulator has v2 samples only for captures; the other events exist in one version
                ...(event_type.startsWith('PAYMENT.CAPTURE.') ? { resource_version: '2.0' } : {}),
              },
            }),
          ),
        );
      }
      // Any event with headers PayPal did not send: the sandbox answers FAILURE (a SUCCESS needs a real delivery)
      await step('verify forged signature', () =>
        checkWebhookSignature(client, requiredEnv('PAYPAL_WEBHOOK_ID'), JSON.stringify(events[0]), FORGED_HEADERS),
      );
    },
    { keepTimes: true },
  );
});
