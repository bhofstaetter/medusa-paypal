import type { Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { errorMessageOf, pathId } from '../../../providers/paypal/client';
import type { PayPalClient } from '../../../providers/paypal/client';
import { emitPayPalAlert, payPalWebhookIdOf } from '../../paypal-checkout';
import { Webhook } from './types';

// Events the plugin needs; without them changes at PayPal are found only by Transaction Search, hours later
export const REQUIRED_WEBHOOK_EVENTS = [
  'CHECKOUT.ORDER.APPROVED',
  'PAYMENT.AUTHORIZATION.CREATED',
  'PAYMENT.AUTHORIZATION.VOIDED',
  'PAYMENT.CAPTURE.COMPLETED',
  'PAYMENT.CAPTURE.PENDING',
  'PAYMENT.CAPTURE.REFUNDED',
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.REFUND.PENDING',
  'PAYMENT.REFUND.FAILED',
  'CUSTOMER.DISPUTE.CREATED',
];
const MISSING_KIND = 'webhook-events-missing';
// Once a day, in the run of this UTC hour
const CHECK_HOUR = 0;

// The webhook's URL and the required events it does not send; shared by the daily check and the admin status page
export async function webhookSubscriptionOf(client: PayPalClient, webhookId: string) {
  const { url, event_types = [] } = await client.request(
    'get webhook',
    'GET',
    `/v1/notifications/webhooks/${pathId('webhook', webhookId)}`,
    { schema: Webhook },
  );
  const subscribed = new Set(event_types.map(({ name }) => name));
  return {
    url,
    missing: subscribed.has('*') ? [] : REQUIRED_WEBHOOK_EVENTS.filter((name) => !subscribed.has(name)),
  };
}

export async function checkWebhookSubscription(container: MedusaContainer, client: PayPalClient, now: Date) {
  if (now.getUTCHours() !== CHECK_HOUR) {
    return;
  }
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const webhookId = payPalWebhookIdOf(container);
  if (!webhookId) {
    return;
  }
  let missing: string[];
  try {
    ({ missing } = await webhookSubscriptionOf(client, webhookId));
  } catch (error) {
    logger.error(`[paypal] webhook check failed: ${errorMessageOf(error)}`);
    return;
  }
  if (missing.length === 0) {
    return;
  }
  logger.error(
    `[paypal] ALERT ${MISSING_KIND}: the PayPal webhook does not send ${missing.join(', ')}; add them to the webhook in the PayPal developer dashboard`,
  );
  await emitPayPalAlert(container, {
    kind: MISSING_KIND,
    reference: now.toISOString().slice(0, 10),
    ids: { missing: missing.join(', ') },
  });
}
