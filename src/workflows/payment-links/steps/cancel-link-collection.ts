import type { IPaymentModuleService } from '@medusajs/framework/types';
import { Modules, PaymentCollectionStatus } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

export const cancelPaymentLinkCollectionStep = createStep(
  'cancel-payment-link-collection',
  async (input: { payment_collection_id: string }, { container }) => {
    await container
      .resolve<IPaymentModuleService>(Modules.PAYMENT)
      .updatePaymentCollections(input.payment_collection_id, { status: PaymentCollectionStatus.CANCELED });
    return new StepResponse(undefined);
  },
);
