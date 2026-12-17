import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { findCollectionByToken } from '../lib/collections';

type Input = { payment_collection_id: string; token: string };

export const assertPaymentLinkPaidStep = createStep('assert-payment-link-paid', async (input: Input, { container }) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const { status } = await findCollectionByToken(query, input.payment_collection_id, input.token);
  if (status !== 'paid') {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'PayPal did not confirm the payment; it is not paid yet');
  }
  return new StepResponse({ status });
});
