import type { IPaymentModuleService } from '@medusajs/framework/types';
import { BigNumber, ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { assertNoOtherPaymentCanTakeMoney, findOpenCollectionOfOrder } from '../lib/collections';
import { PAYMENT_LINK_TOKEN_KEY, newPaymentLinkToken } from '../lib/token';

export const issuePaymentLinkTokenStep = createStep(
  'issue-payment-link-token',
  async (input: { order_id: string }, { container }) => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
    const collection = await findOpenCollectionOfOrder(query, input.order_id);
    assertNoOtherPaymentCanTakeMoney(collection);
    const existing = collection.metadata?.[PAYMENT_LINK_TOKEN_KEY];
    const token = typeof existing === 'string' && existing !== '' ? existing : newPaymentLinkToken();
    const created = token !== existing;
    if (created) {
      await payment.updatePaymentCollections(collection.id, {
        metadata: { ...collection.metadata, [PAYMENT_LINK_TOKEN_KEY]: token },
      });
    }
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
