import type {
  OrderDTO,
  OrderTransactionDTO,
  PaymentDTO,
  RefundDTO,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { MathBN, OrderStatus, PaymentEvents } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow, transform, when } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';
import {
  addOrderTransactionStep,
  emitEventStep,
  refundPaymentStep,
  useQueryGraphStep,
  useRemoteQueryStep,
} from '@medusajs/medusa/core-flows';
import type { RefundPaymentWorkflowInput } from '@medusajs/medusa/core-flows';

import type { Nullish, Related } from '../../../shared/queried-money';

const PaymentOrderStatus = z
  .object({ payment_collection: z.object({ order: z.object({ status: z.unknown().optional() }).nullish() }) })
  .optional();

const EarlierRefund = z.object({ id: z.string(), idempotency_key: z.string().nullish() }) satisfies z.ZodType<
  Pick<RefundDTO, 'id'> & Nullish<Pick<RefundDTO, 'idempotency_key'>>
>;
const OrderTransaction = z.object({
  reference: z.string().nullish(),
  reference_id: z.string().nullish(),
}) satisfies z.ZodType<Nullish<Pick<OrderTransactionDTO, 'reference' | 'reference_id'>>>;
const RefundedOrder = z.object({
  id: z.string().optional(),
  transactions: z.array(OrderTransaction.nullable()).nullish(),
}) satisfies z.ZodType<
  { id?: OrderDTO['id'] | undefined } & Nullish<
    Related<Pick<OrderDTO, 'transactions'>, z.infer<typeof OrderTransaction> | null>
  >
>;
const PaymentBeforeRefund = z.object({
  refunds: z.array(EarlierRefund.nullable()),
  payment_collection: z.object({ order: RefundedOrder.nullish() }),
}) satisfies z.ZodType<
  Related<Required<Pick<PaymentDTO, 'refunds'>>, z.infer<typeof EarlierRefund> | null> &
    Related<
      Required<Pick<PaymentDTO, 'payment_collection'>>,
      { order?: z.infer<typeof RefundedOrder> | null | undefined }
    >
>;

export async function isOrderOfPaymentCanceled(query: Pick<RemoteQueryFunction, 'graph'>, paymentId: string) {
  const { data } = await query.graph({
    entity: 'payment',
    fields: ['payment_collection.order.status'],
    filters: { id: paymentId },
  });
  return PaymentOrderStatus.parse(data[0])?.payment_collection.order?.status === OrderStatus.CANCELED;
}

// refundPaymentWorkflow additionally books a credit line, which Medusa refuses on canceled orders (create-order-refund-credit-lines.js).
// Its order lock guards that credit line against order changes, which Medusa refuses on canceled orders too: no lock here
export const REFUND_OF_CANCELED_ORDER_WORKFLOW_ID = 'refund-payment-of-canceled-order';
export const refundPaymentOfCanceledOrderWorkflow = createWorkflow(
  REFUND_OF_CANCELED_ORDER_WORKFLOW_ID,
  function (input: RefundPaymentWorkflowInput) {
    const queried = useQueryGraphStep({
      entity: 'payment',
      fields: [
        'refunds.id',
        'refunds.idempotency_key',
        'payment_collection.order.id',
        'payment_collection.order.transactions.reference',
        'payment_collection.order.transactions.reference_id',
      ],
      filters: { id: input.payment_id },
      options: { isList: false, throwIfKeyNotFound: true },
    });
    when('refund-reason-exists', { input }, (data) => data.input.refund_reason_id !== undefined).then(
      () =>
        void useRemoteQueryStep({
          entry_point: 'refund_reason',
          fields: ['id'],
          variables: { id: input.refund_reason_id },
          list: false,
          throw_if_key_not_found: true,
        }),
    );
    const payment = refundPaymentStep(input);
    const before = transform({ queried }, (data) => PaymentBeforeRefund.parse(data.queried.data));
    const transactions = transform({ input, before, payment }, (data) => {
      const orderId = data.before.payment_collection.order?.id;
      if (orderId === undefined) {
        return [];
      }
      const earlierRefundIds = new Set(data.before.refunds.map((refund) => refund?.id));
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
    // as refundPaymentWorkflow (refund-payment.js 2.24.1:155): a replay is a run whose refund was already booked in the order
    const refundedNow = transform({ input, before }, (data) => {
      const key = data.input.idempotency_key;
      const earlier = data.before.refunds.find((refund) => key !== undefined && refund?.idempotency_key === key);
      const booked = (data.before.payment_collection.order?.transactions ?? []).some(
        (trx) => trx?.reference === 'refund' && trx.reference_id === earlier?.id,
      );
      return earlier === undefined || !booked;
    });
    when('refunded-now', { refundedNow }, (data) => data.refundedNow).then(() =>
      emitEventStep({ eventName: PaymentEvents.REFUNDED, data: { id: payment.id } }),
    );
    return new WorkflowResponse(payment);
  },
);
