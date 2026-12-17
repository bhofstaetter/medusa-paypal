import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { paymentSessionDataWithOrderDetails } from '../../paypal-checkout';

export const paymentLinkSessionDataStep = createStep(
  'payment-link-session-data',
  async (input: { order_id: string }, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    return new StepResponse(await paymentSessionDataWithOrderDetails(query, input.order_id));
  },
);
