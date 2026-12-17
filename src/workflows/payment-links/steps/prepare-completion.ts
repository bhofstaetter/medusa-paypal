import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { PAYPAL_PROVIDER_ID, recordPayPalFundingSource } from '../../paypal-checkout';
import { assertOpenForPayment, findCollectionByToken } from '../lib/collections';
import { completionOfMatchingSession } from '../lib/session';

type Input = { payment_collection_id: string; token: string; paypal_funding_source?: string | undefined };

export const preparePaymentLinkCompletionStep = createStep(
  'prepare-payment-link-completion',
  async (input: Input, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    const { collection, status } = await findCollectionByToken(query, input.payment_collection_id, input.token);
    assertOpenForPayment(status);
    const completion = completionOfMatchingSession(collection, PAYPAL_PROVIDER_ID);
    // the workflow holds the completion lock of the collection
    const deps = {
      payment: container.resolve(Modules.PAYMENT),
      logger: container.resolve(ContainerRegistrationKeys.LOGGER),
    };
    await recordPayPalFundingSource(deps, collection.payment_sessions, input);
    return new StepResponse(completion);
  },
);
