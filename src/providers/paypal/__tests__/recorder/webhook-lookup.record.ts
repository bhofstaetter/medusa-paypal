import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { recordScenario, settled } from './record';
import { requiredEnv } from './required-env';

// The webhook's URL names the recorder's own host; the repo is public
const withExampleUrl = (body: unknown) =>
  typeof body === 'object' && body !== null ? { ...body, url: 'https://example.com/paypal-webhook' } : body;

it('webhook-lookup', async () => {
  await recordScenario('webhook-lookup', async ({ client, step }) => {
    await step(
      'get webhook',
      () =>
        client.request('get webhook', 'GET', `/v1/notifications/webhooks/${requiredEnv('PAYPAL_WEBHOOK_ID')}`, {
          schema: z.unknown(),
        }),
      { keep: withExampleUrl },
    );
    await step('get webhook unknown', () =>
      settled(
        client.request('get webhook', 'GET', '/v1/notifications/webhooks/0UNKNOWN0WEBHOOK0ID0000000', {
          schema: z.unknown(),
        }),
      ),
    );
  });
});
