import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { paymentLinkViewOf } from '../../../../workflows/payment-links';

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  // Nie aus der Query: Medusas Request-Log schreibt die URL samt Query mit (Befund F-023)
  const payment_link = await paymentLinkViewOf(query, req.params['id'] ?? '', req.headers['x-payment-link-token']);
  res.json({ payment_link });
}
