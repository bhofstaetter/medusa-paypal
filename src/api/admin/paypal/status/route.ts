import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';

import { payPalStatusOf } from '../../../../workflows/paypal-reconciliation';

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  res.json(await payPalStatusOf(req.scope));
}
