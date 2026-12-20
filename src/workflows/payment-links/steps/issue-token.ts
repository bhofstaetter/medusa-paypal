import type { IPaymentModuleService, MedusaContainer } from '@medusajs/framework/types';
import { BigNumber, ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';
import { deletePaymentSessionsWorkflow } from '@medusajs/medusa/core-flows';

import { withCompletionOfCollectionLocked } from '../../paypal-checkout';
import { findOpenCollectionOfOrder, otherProviderSessionsToDeleteOf } from '../lib/collections';
import { paymentLinkBusy, paymentLinkRefusal } from '../lib/conflict';
import { PAYMENT_LINK_TOKEN_KEY, newPaymentLinkToken } from '../lib/token';

async function deleteSessionsOf(container: MedusaContainer, sessions: { id: string; provider_id: string }[]) {
  if (sessions.length === 0) {
    return;
  }
  // Medusa's workflow lets each provider cancel on its side and recreates the deleted sessions if one delete fails
  const { errors } = await deletePaymentSessionsWorkflow(container).run({
    input: { ids: sessions.map(({ id }) => id) },
    throwOnError: false,
  });
  if (errors.length > 0) {
    const providers = [...new Set(sessions.map(({ provider_id }) => provider_id))].join(', ');
    throw paymentLinkRefusal(
      `The open payment session of ${providers} could not be canceled at that provider, so no payment link was created. Try again later. Nothing was changed.`,
    );
  }
}

export const issuePaymentLinkTokenStep = createStep(
  'issue-payment-link-token',
  async (input: { order_id: string }, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
    const { id: lockedId } = await findOpenCollectionOfOrder(query, input.order_id);
    // The completion lock keeps the store session route and the link workflows out between check, delete and token
    const issued = await withCompletionOfCollectionLocked(
      {
        query,
        locking: container.resolve(Modules.LOCKING),
        busy: paymentLinkBusy,
        logger: container.resolve(ContainerRegistrationKeys.LOGGER),
      },
      lockedId,
      async () => {
        const collection = await findOpenCollectionOfOrder(query, input.order_id);
        if (collection.id !== lockedId) {
          throw paymentLinkRefusal('The open payment of the order changed meanwhile. Try again. Nothing was changed.');
        }
        await deleteSessionsOf(container, otherProviderSessionsToDeleteOf(collection));
        const existing = collection.metadata?.[PAYMENT_LINK_TOKEN_KEY];
        const token = typeof existing === 'string' && existing !== '' ? existing : newPaymentLinkToken();
        const created = token !== existing;
        if (created) {
          await payment.updatePaymentCollections(collection.id, {
            metadata: { ...collection.metadata, [PAYMENT_LINK_TOKEN_KEY]: token },
          });
        }
        return { collection, token, created };
      },
    );
    const { collection, token, created } = issued;
    return new StepResponse(
      {
        payment_collection_id: collection.id,
        amount: new BigNumber(collection.amount).numeric,
        currency_code: collection.currency_code,
        token,
      },
      created ? { id: collection.id, metadata: collection.metadata ?? {} } : undefined,
    );
  },
  async (previous, { container }) => {
    if (previous) {
      await container.resolve<IPaymentModuleService>(Modules.PAYMENT).updatePaymentCollections(previous.id, {
        metadata: previous.metadata,
      });
    }
  },
);
