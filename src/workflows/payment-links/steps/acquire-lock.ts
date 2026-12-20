import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { paymentCollectionLockKeyOf } from '../../paypal-checkout/lib/completion-lock';
import { acquireLocked, releaseLocked } from '../../paypal-checkout/lib/execute-locked';
import { paymentLinkBusy } from '../lib/conflict';

// Medusa's acquireLockStep and releaseLockStep skip in a sub workflow, but not in the same way for both in every version:
// both steps of the plugin take part in every workflow, the owner is the transaction of the workflow
function ownerOf(transactionId: string | undefined) {
  if (!transactionId) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'A step of a workflow has a transaction id');
  }
  return transactionId;
}

export const acquirePaymentLinkLockStep = createStep(
  'acquire-payment-link-lock',
  async (input: { payment_collection_id: string; timeout: number }, { container, transactionId }) => {
    const ownerId = ownerOf(transactionId);
    const key = paymentCollectionLockKeyOf(input.payment_collection_id);
    await acquireLocked(container.resolve(Modules.LOCKING), key, ownerId, {
      timeout: input.timeout,
      busy: paymentLinkBusy,
      logger: container.resolve(ContainerRegistrationKeys.LOGGER),
    });
    return new StepResponse(undefined, { key, ownerId });
  },
  async (acquired, { container }) => {
    if (acquired) {
      await container.resolve(Modules.LOCKING).release(acquired.key, { ownerId: acquired.ownerId });
    }
  },
);

export const releasePaymentLinkLockStep = createStep(
  'release-payment-link-lock',
  async (input: { payment_collection_id: string }, { container, transactionId }) => {
    // A failing release must not fail the workflow: its compensation would cancel a payment that PayPal holds
    await releaseLocked(
      container.resolve(Modules.LOCKING),
      paymentCollectionLockKeyOf(input.payment_collection_id),
      ownerOf(transactionId),
      container.resolve(ContainerRegistrationKeys.LOGGER),
    );
    return new StepResponse();
  },
);
