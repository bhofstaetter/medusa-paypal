import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { paymentLinkViewOf } from '../../../../workflows/payment-links';

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  // Never from the query: Medusa's request log writes the URL including the query
  const payment_link = await paymentLinkViewOf(query, req.params['id'] ?? '', req.headers['x-payment-link-token']);
  res.json({ payment_link });
}
