import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { POST as refundPayment } from '@medusajs/medusa/api/admin/payments/[id]/refund/route';
import { refetchPayment } from '@medusajs/medusa/api/admin/payments/helpers';

import {
  isOrderOfPaymentCanceled,
  refundPaymentExclusively,
  refundPaymentOfCanceledOrderWorkflow,
} from '../../../../../workflows/paypal-checkout';

export const POST: typeof refundPayment = (req, res) => {
  const paymentId = req.params['id'] ?? '';
  return refundPaymentExclusively(req.scope.resolve(Modules.LOCKING), paymentId, async () => {
    if (!(await isOrderOfPaymentCanceled(req.scope.resolve(ContainerRegistrationKeys.QUERY), paymentId))) {
      return refundPayment(req, res);
    }
    await refundPaymentOfCanceledOrderWorkflow(req.scope).run({
      input: { payment_id: paymentId, created_by: req.auth_context.actor_id, ...req.validatedBody },
    });
    res.status(200).json({ payment: await refetchPayment(paymentId, req.scope, req.queryConfig.fields) });
  });
};
