import type { RefundDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, OrderStatus, PaymentEvents } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow, transform, when } from '@medusajs/framework/workflows-sdk';
import {
  addOrderTransactionStep,
  emitEventStep,
  refundPaymentStep,
  useQueryGraphStep,
  useRemoteQueryStep,
} from '@medusajs/medusa/core-flows';
import type { RefundPaymentWorkflowInput } from '@medusajs/medusa/core-flows';

export async function isOrderOfPaymentCanceled(query: Pick<RemoteQueryFunction, 'graph'>, paymentId: string) {
  const { data } = await query.graph({
    entity: 'payment',
    fields: ['payment_collection.order.status'],
    filters: { id: paymentId },
  });
  return data[0]?.payment_collection.order?.status === OrderStatus.CANCELED;
}

// refundPaymentWorkflow additionally books a credit line, which Medusa refuses on canceled orders (create-order-refund-credit-lines.js).
// Its order lock guards that credit line against order changes, which Medusa refuses on canceled orders too: no lock here
export const REFUND_OF_CANCELED_ORDER_WORKFLOW_ID = 'refund-payment-of-canceled-order';
export const refundPaymentOfCanceledOrderWorkflow = createWorkflow(
  REFUND_OF_CANCELED_ORDER_WORKFLOW_ID,
  function (input: RefundPaymentWorkflowInput) {
    const { data: before } = useQueryGraphStep({
      entity: 'payment',
      fields: ['refunds.id', 'payment_collection.order.id'],
      filters: { id: input.payment_id },
      options: { isList: false, throwIfKeyNotFound: true },
    });
    when('refund-reason-exists', { input }, (data) => data.input.refund_reason_id !== undefined).then(() =>
      useRemoteQueryStep({
        entry_point: 'refund_reason',
        fields: ['id'],
        variables: { id: input.refund_reason_id },
        list: false,
        throw_if_key_not_found: true,
      }),
    );
    const payment = refundPaymentStep(input);
    const transactions = transform({ input, before, payment }, (data) => {
      const orderId = data.before.payment_collection.order?.id;
      if (orderId === undefined) {
        return [];
      }
      const earlierRefundIds = new Set(data.before.refunds.map((refund: Pick<RefundDTO, 'id'> | null) => refund?.id));
      return (data.payment.refunds ?? [])
        .filter(
          (refund) =>
            (data.input.idempotency_key !== undefined && refund.idempotency_key === data.input.idempotency_key) ||
            !earlierRefundIds.has(refund.id),
        )
        .map((refund) => ({
          order_id: orderId,
          amount: MathBN.mult(refund.raw_amount ?? refund.amount, -1),
          currency_code: data.payment.currency_code,
          reference: 'refund',
          reference_id: refund.id,
        }));
    });
    addOrderTransactionStep(transactions);
    // as refundPaymentWorkflow, not for a replay that refunded nothing new
    const refundedNow = transform({ before, payment }, (data) => {
      const earlierRefundIds = new Set(data.before.refunds.map((refund: Pick<RefundDTO, 'id'> | null) => refund?.id));
      return (data.payment.refunds ?? []).some((refund) => !earlierRefundIds.has(refund.id));
    });
    when('refunded-now', { refundedNow }, (data) => data.refundedNow).then(() =>
      emitEventStep({ eventName: PaymentEvents.REFUNDED, data: { id: payment.id } }),
    );
    return new WorkflowResponse(payment);
  },
);
