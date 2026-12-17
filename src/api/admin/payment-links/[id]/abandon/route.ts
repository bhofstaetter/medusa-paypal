import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { abandonPaymentLinkPaymentWorkflow, answerPaymentLinkConflict } from '../../../../../workflows/payment-links';

const BUSY_MESSAGE = 'Die Zahlung wird gerade von einem anderen Aufruf bearbeitet. Bitte gleich erneut versuchen.';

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
