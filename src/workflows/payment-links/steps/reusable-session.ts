import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';

import { CALL_LIMITS, PayPalApiError, pathId } from '../../../providers/paypal/client';
import type { PayPalClient } from '../../../providers/paypal/client';
import { PAYPAL_PROVIDER_ID, payPalClientOf } from '../../paypal-checkout';
import { findCollectionByToken } from '../lib/collections';
import { paymentLinkConflict } from '../lib/conflict';
import { pendingSessionOf, pendingSessionOfOpenAmount, storefrontSessionOf } from '../lib/session';

type Input = { payment_collection_id: string; token: string };

const ReportedOrderStatus = z.union([
  z.looseObject({ status: z.unknown().optional() }),
  z
    .unknown()
    .refine((body) => body !== null && body !== undefined)
    .transform(() => ({ status: undefined })),
]);

const OPEN_ORDER_STATUSES = new Set(['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED']);

async function orderStatusAtPayPal(client: PayPalClient | undefined, orderId: string): Promise<string | undefined> {
  if (!client) {
    return undefined;
  }
  try {
    const order = await client.request('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`, {
      schema: ReportedOrderStatus,
    });
    return typeof order.status === 'string' ? order.status : undefined;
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
    const status =
      typeof orderId === 'string'
        ? await orderStatusAtPayPal(payPalClientOf(container, CALL_LIMITS), orderId)
        : undefined;
    if (status === 'COMPLETED') {
      throw paymentLinkConflict('PayPal has already completed the payment for this link');
    }
    const coversOpenAmount = pendingSessionOfOpenAmount(collection, PAYPAL_PROVIDER_ID) !== undefined;
    const reusable = coversOpenAmount && status !== undefined && OPEN_ORDER_STATUSES.has(status);
    return new StepResponse(reusable ? storefrontSessionOf(data) : null);
  },
);
