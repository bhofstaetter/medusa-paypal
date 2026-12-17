import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { abandonPaymentLinkPaymentWorkflow, answerPaymentLinkConflict } from '../../../../../workflows/payment-links';

const BUSY_MESSAGE = 'The payment is being processed by another request. Please try again shortly.';

export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const payment_collection_id = req.params['id'] ?? '';
  try {
    await abandonPaymentLinkPaymentWorkflow(req.scope).run({ input: { payment_collection_id } });
    res.json({ payment_collection_id });
  } catch (error) {
    if (answerPaymentLinkConflict(req.scope.resolve(ContainerRegistrationKeys.LOGGER), res, error, BUSY_MESSAGE))
      return;
    throw error;
  }
}
