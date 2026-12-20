import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { POST as refundPayment } from '@medusajs/medusa/api/admin/payments/[id]/refund/route';
import { refetchPayment } from '@medusajs/medusa/api/admin/payments/helpers';

import {
  REFUND_BUSY_CODE,
  isOrderOfPaymentCanceled,
  refundPaymentExclusively,
  refundPaymentOfCanceledOrderWorkflow,
} from '../../../../../workflows/paypal-checkout';

export const POST: typeof refundPayment = async (req, res) => {
  const paymentId = req.params['id'] ?? '';
  try {
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);
    return await refundPaymentExclusively(
      req.scope.resolve(Modules.LOCKING),
      paymentId,
      async () => {
        if (!(await isOrderOfPaymentCanceled(req.scope.resolve(ContainerRegistrationKeys.QUERY), paymentId))) {
          return refundPayment(req, res);
        }
        await refundPaymentOfCanceledOrderWorkflow(req.scope).run({
          input: { payment_id: paymentId, created_by: req.auth_context.actor_id, ...req.validatedBody },
        });
        res.status(200).json({ payment: await refetchPayment(paymentId, req.scope, req.queryConfig.fields) });
      },
      logger,
    );
  } catch (error) {
    // Medusa's error handler replaces the text of every CONFLICT with a generic retry message
    if (MedusaError.isMedusaError(error) && error.code === REFUND_BUSY_CODE) {
      // res is typed for the success body of Medusa's route
      res
        .status(409)
        .type('json')
        .end(JSON.stringify({ code: error.code, type: error.type, message: error.message }));
      return;
    }
    throw error;
  }
};
