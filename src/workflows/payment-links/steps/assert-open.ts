import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { assertOpenForPayment, findCollectionByToken } from '../lib/collections';

type Input = { payment_collection_id: string; token: string };

export const assertPaymentLinkOpenStep = createStep('assert-payment-link-open', async (input: Input, { container }) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const { status, orderId } = await findCollectionByToken(query, input.payment_collection_id, input.token);
  assertOpenForPayment(status);
  return new StepResponse({ payment_collection_id: input.payment_collection_id, order_id: orderId });
});
