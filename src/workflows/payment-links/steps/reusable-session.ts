import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { PayPalApiError, PayPalClient, pathId } from '../../../providers/paypal/client';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { findCollectionByToken } from '../lib/collections';
import { paymentLinkConflict } from '../lib/conflict';
import { pendingSessionOf, pendingSessionOfOpenAmount } from '../lib/session';

type Input = { payment_collection_id: string; token: string };

const OPEN_ORDER_STATUSES = new Set(['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED']);

async function orderStatusAtPayPal(orderId: string): Promise<string | undefined> {
  const {
    PAYPAL_CLIENT_ID: clientId,
    PAYPAL_CLIENT_SECRET: clientSecret,
    PAYPAL_ENVIRONMENT: environment,
  } = process.env;
  if (!clientId || !clientSecret) {
    return undefined;
  }
  const client = new PayPalClient(clientId, clientSecret, environment === 'production' ? 'production' : 'sandbox');
  try {
    const order = await client.request<{ status: string }>(
      'get order',
      'GET',
      `/v2/checkout/orders/${pathId('order', orderId)}`,
    );
    return order.status;
  } catch (error) {
    if (error instanceof PayPalApiError && error.httpStatus === 404) {
      return undefined;
    }
    throw error;
  }
}

export const reusablePaymentLinkSessionStep = createStep(
  'reusable-payment-link-session',
  async (input: Input, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    const { collection } = await findCollectionByToken(query, input.payment_collection_id, input.token);
    const data = pendingSessionOf(collection, PAYPAL_PROVIDER_ID)?.data;
    const orderId = data?.['paypal_order_id'];
    const status = typeof orderId === 'string' ? await orderStatusAtPayPal(orderId) : undefined;
    if (status === 'COMPLETED') {
      throw paymentLinkConflict('PayPal has already completed the payment for this link');
    }
    const coversOpenAmount = pendingSessionOfOpenAmount(collection, PAYPAL_PROVIDER_ID) !== undefined;
    const reusable = coversOpenAmount && status !== undefined && OPEN_ORDER_STATUSES.has(status);
    return new StepResponse(reusable ? { paypal_order_id: orderId, intent: data?.['intent'] } : null);
  },
);
