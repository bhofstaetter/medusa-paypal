import type { IPaymentModuleService } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { errorMessageOf } from '../../../providers/paypal/client';
import { paymentLinkRefusal } from '../lib/conflict';

export const cancelStuckPaymentLinkPaymentStep = createStep(
  'cancel-stuck-payment-link-payment',
  async (input: { payment_id: string; canceled: boolean }, { container }) => {
    if (!input.canceled) {
      try {
        await container.resolve<IPaymentModuleService>(Modules.PAYMENT).cancelPayment(input.payment_id);
      } catch (error) {
        throw paymentLinkRefusal(
          `Die Zahlung konnte nicht storniert werden (${errorMessageOf(error)}). Es wurde nichts geändert.`,
        );
      }
    }
    return new StepResponse(undefined);
  },
);
