import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { assertOpenForPayment, findCollectionByToken } from '../lib/collections';
import { completionOfMatchingSession } from '../lib/session';

type Input = { payment_collection_id: string; token: string };

export const preparePaymentLinkCompletionStep = createStep(
  'prepare-payment-link-completion',
  async (input: Input, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    const { collection, status } = await findCollectionByToken(query, input.payment_collection_id, input.token);
    assertOpenForPayment(status);
    return new StepResponse(completionOfMatchingSession(collection, PAYPAL_PROVIDER_ID));
  },
);
