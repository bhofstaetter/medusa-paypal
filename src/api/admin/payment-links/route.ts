import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  createPaymentLinkWorkflow,
  orderIdOf,
  paymentLinkUrl,
  stuckPaymentLinkOfOrder,
} from '../../../workflows/payment-links';

export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const order_id = orderIdOf(req.body);
  const { result } = await createPaymentLinkWorkflow(req.scope).run({ input: { order_id } });
  const { token, ...link } = result;
  res.json({
    payment_link: { ...link, url: paymentLinkUrl(link.payment_collection_id, token, process.env['STOREFRONT_URL']) },
  });
}

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const order_id = orderIdOf({ order_id: req.query['order_id'] });
  const stuck_payment = await stuckPaymentLinkOfOrder(req.scope.resolve(ContainerRegistrationKeys.QUERY), order_id);
  res.json({ stuck_payment });
}
