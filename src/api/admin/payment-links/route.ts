import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  ADMIN_BUSY_MESSAGE,
  PAYPAL_CHECK_LIMITS,
  assertStorefrontUrl,
  answerPaymentLinkConflict,
  createPaymentLinkWorkflow,
  orderIdOf,
  paymentLinkUrl,
  stuckPaymentLinkOfOrder,
} from '../../../workflows/payment-links';
import { payPalClientOf } from '../../../workflows/paypal-checkout';

export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const order_id = orderIdOf(req.body);
  // Before the workflow stores a token and emits the event
  assertStorefrontUrl(process.env['STOREFRONT_URL']);
  try {
    const { result } = await createPaymentLinkWorkflow(req.scope).run({ input: { order_id } });
    const { token, ...link } = result;
    res.json({
      payment_link: { ...link, url: paymentLinkUrl(link.payment_collection_id, token, process.env['STOREFRONT_URL']) },
    });
  } catch (error) {
    // Medusa's error handler replaces the text of every CONFLICT with a generic retry message
    if (answerPaymentLinkConflict(req.scope.resolve(ContainerRegistrationKeys.LOGGER), res, error, ADMIN_BUSY_MESSAGE))
      return;
    throw error;
  }
}

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const order_id = orderIdOf({ order_id: req.query['order_id'] });
  const stuck_payment = await stuckPaymentLinkOfOrder(
    req.scope.resolve(ContainerRegistrationKeys.QUERY),
    payPalClientOf(req.scope, PAYPAL_CHECK_LIMITS),
    order_id,
  );
  res.json({ stuck_payment });
}
