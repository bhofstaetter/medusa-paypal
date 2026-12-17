import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  answerPaymentLinkConflict,
  startPaymentLinkPayPalSessionWorkflow,
  tokenOf,
} from '../../../../../workflows/payment-links';

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const token = tokenOf(req.body);
  try {
    const { result } = await startPaymentLinkPayPalSessionWorkflow(req.scope).run({
      input: { payment_collection_id: req.params['id'] ?? '', token },
    });
    res.json(result);
  } catch (error) {
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);
    if (!answerPaymentLinkConflict(logger, res, error)) throw error;
  }
}
