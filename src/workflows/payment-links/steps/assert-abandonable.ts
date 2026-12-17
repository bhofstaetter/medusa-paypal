import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { payPalClientOf } from '../../paypal-checkout';
import { PAYPAL_CHECK_LIMITS, abandonTargetOf } from '../lib/abandon-target';

export const assertPaymentLinkAbandonableStep = createStep(
  'assert-payment-link-abandonable',
  async (input: { payment_collection_id: string }, { container }) =>
    new StepResponse(
      await abandonTargetOf(
        container.resolve(ContainerRegistrationKeys.QUERY),
        payPalClientOf(container, PAYPAL_CHECK_LIMITS),
        input.payment_collection_id,
      ),
    ),
);
