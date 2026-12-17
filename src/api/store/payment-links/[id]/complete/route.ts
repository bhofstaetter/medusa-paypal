import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  answerPaymentLinkConflict,
  completionOf,
  completePaymentLinkWorkflow,
  paymentLinkCompletionErrorOf,
} from '../../../../../workflows/payment-links';

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const { token, paypal_funding_source } = completionOf(req.body);
  const access = { payment_collection_id: req.params['id'] ?? '', token };
  try {
    const { result } = await completePaymentLinkWorkflow(req.scope).run({
      input: { ...access, paypal_funding_source },
    });
    res.json(result);
  } catch (error) {
    const answer = await paymentLinkCompletionErrorOf(req.scope, access, error);
    if (answerPaymentLinkConflict(req.scope.resolve(ContainerRegistrationKeys.LOGGER), res, answer)) return;
    throw answer;
  }
}
