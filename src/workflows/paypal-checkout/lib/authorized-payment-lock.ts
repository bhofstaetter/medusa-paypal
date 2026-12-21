import type { PaymentDTO, RemoteQueryFunction, ReturnDTO } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import {
  addShippingMethodToCartWorkflowId,
  addToCartWorkflowId,
  batchLinksWorkflowId,
  capturePaymentWorkflowId,
  confirmClaimRequestWorkflowId,
  confirmDraftOrderEditWorkflowId,
  confirmExchangeRequestWorkflowId,
  confirmOrderEditRequestWorkflowId,
  confirmReturnReceiveWorkflowId,
  confirmReturnRequestWorkflowId,
  createCartCreditLinesWorkflowId,
  createLinksWorkflowId,
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  createPaymentSessionsWorkflowId,
  deleteCartCreditLinesWorkflowId,
  deleteLineItemsWorkflowId,
  dismissLinksWorkflowId,
  deleteOrderPaymentCollectionsId,
  deletePaymentSessionsWorkflowId,
  markPaymentCollectionAsPaidId,
  processPaymentWorkflowId,
  refreshCartPromotionAdjustmentsWorkflowId,
  refreshCartItemsWorkflowId,
  refreshCartShippingMethodsWorkflowId,
  refreshPaymentCollectionForCartWorkflowId,
  refundPaymentAndRecreatePaymentSessionWorkflowId,
  refundPaymentWorkflowId,
  refundPaymentsWorkflowId,
  requestDraftOrderEditId,
  transferCartCustomerWorkflowId,
  updateCartPromotionsWorkflowId,
  updateCartWorkflowId,
  updateLineItemInCartWorkflowId,
  updateLinksWorkflowId,
  updateTaxLinesWorkflowId,
  upsertTaxLinesWorkflowId,
} from '@medusajs/medusa/core-flows';

import type { Nullish } from '../../../shared/queried-money';
import { REFUND_OF_CANCELED_ORDER_WORKFLOW_ID } from './canceled-order-refund';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
const OrderIdRow = z.object({ order_id: z.string().nullish() }).optional() satisfies z.ZodType<
  Nullish<Pick<ReturnDTO, 'order_id'>> | undefined
>;
const PaymentStateRow = z.object({
  provider_id: z.string().nullish(),
  captured_at: z.unknown().optional(),
  canceled_at: z.unknown().optional(),
}) satisfies z.ZodType<
  Nullish<Pick<PaymentDTO, 'provider_id'>> &
    Partial<Record<keyof Pick<PaymentDTO, 'captured_at' | 'canceled_at'>, unknown>>
>;
const OrderPaymentsRow = z
  .object({
    payment_collections: z
      .array(
        z
          .object({
            payments: z.array(PaymentStateRow.nullable()).nullish(),
          })
          .nullable(),
      )
      .nullish(),
  })
  .optional();

export type OrderEditTarget = 'order' | 'order_claim' | 'order_exchange' | 'return';

export async function findOrderIdOf(query: Query, target: OrderEditTarget, id: string): Promise<string | undefined> {
  if (target === 'order') {
    return id;
  }
  const { data } = await query.graph({ entity: target, fields: ['order_id'], filters: { id } });
  return OrderIdRow.parse(data[0])?.order_id ?? undefined;
}

export async function assertOrderPayPalPaymentIsCaptured(query: Query, orderId: string): Promise<void> {
  const { data } = await query.graph({
    entity: 'order',
    fields: [
      'id',
      'payment_collections.payments.provider_id',
      'payment_collections.payments.captured_at',
      'payment_collections.payments.canceled_at',
    ],
    filters: { id: orderId },
  });
  const payments = (OrderPaymentsRow.parse(data[0])?.payment_collections ?? []).flatMap(
    (collection) => collection?.payments ?? [],
  );
  const onlyAuthorized = payments.some(
    (payment) => payment?.provider_id === PAYPAL_PROVIDER_ID && !payment.captured_at && !payment.canceled_at,
  );
  if (onlyAuthorized) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The PayPal payment of order ${orderId} is only authorized; capture it first (Medusa would cancel the authorization when the order changes)`,
    );
  }
}

const LOCKED_WORKFLOW_IDS = new Set([
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  confirmOrderEditRequestWorkflowId,
  confirmClaimRequestWorkflowId,
  confirmExchangeRequestWorkflowId,
  confirmReturnRequestWorkflowId,
  confirmReturnReceiveWorkflowId,
  confirmDraftOrderEditWorkflowId,
  requestDraftOrderEditId,
  'cancel-payment-collection',
  // run directly they skip the completion lock of the routes and may delete a session PayPal is charging
  createPaymentSessionsWorkflowId,
  deletePaymentSessionsWorkflowId,
  deleteOrderPaymentCollectionsId,
  // cart workflows delete the cart's sessions too, without the held check of the cart routes; when deletePayment refuses
  // because PayPal holds the money, Medusa keeps the raised collection amount (create-cart stays open: a new cart has no
  // sessions). The next five delete none but change the cart's total (adjustments, credit lines, shipping methods, tax
  // lines) without refreshing the collection, so a capture whose answer was lost no longer matches the cart
  refreshCartPromotionAdjustmentsWorkflowId,
  createCartCreditLinesWorkflowId,
  deleteCartCreditLinesWorkflowId,
  refreshCartShippingMethodsWorkflowId,
  upsertTaxLinesWorkflowId,
  addShippingMethodToCartWorkflowId,
  addToCartWorkflowId,
  deleteLineItemsWorkflowId,
  refreshCartItemsWorkflowId,
  refreshPaymentCollectionForCartWorkflowId,
  transferCartCustomerWorkflowId,
  updateCartPromotionsWorkflowId,
  updateCartWorkflowId,
  updateLineItemInCartWorkflowId,
  updateTaxLinesWorkflowId,
  // the generic link workflows write any link their input names, e.g. dismiss the collection of a cart PayPal charged,
  // so the capture webhook finds no cart to complete; Medusa's own routes run them in-process, not by this route
  batchLinksWorkflowId,
  createLinksWorkflowId,
  dismissLinksWorkflowId,
  updateLinksWorkflowId,
]);

// These capture or refund PayPal money: run directly they skip the full-capture-only guard, the exclusive refund route
// and, for mark-as-paid, the completion lock its route holds (process-payment takes the amount from its input).
// cancel-order stays open on purpose: the admin cancel route runs the same workflow with the same money effect; the run
// route only lets the caller choose canceled_by (an audit field, docs/admin.md "Cancel").
const MONEY_WORKFLOW_IDS = new Set([
  capturePaymentWorkflowId,
  refundPaymentWorkflowId,
  refundPaymentsWorkflowId,
  'refund-captured-payments-workflow', // core-flows does not export its id
  refundPaymentAndRecreatePaymentSessionWorkflowId,
  processPaymentWorkflowId,
  markPaymentCollectionAsPaidId,
  REFUND_OF_CANCELED_ORDER_WORKFLOW_ID,
]);

// The three workflows with a lock step own it by the transaction id of the run, so a run by id
// (/admin/workflows-executions/:id/run) of the same transaction could re-enter it; all four run from the routes of the
// payment link only (create-payment-link takes its lock inside a step with a random owner, but belongs to the same set)
const PAYMENT_LINK_WORKFLOW_IDS = new Set([
  'create-payment-link',
  'start-payment-link-pay-pal-session',
  'complete-payment-link',
  'abandon-payment-link-payment',
]);

export function assertWorkflowIsNotLocked(workflowId: string): void {
  if (PAYMENT_LINK_WORKFLOW_IDS.has(workflowId)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The workflow ${workflowId} belongs to the payment link; use the routes of the payment link instead`,
    );
  }
  if (MONEY_WORKFLOW_IDS.has(workflowId)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The workflow ${workflowId} can capture or refund a PayPal payment without the plugin's checks; use POST /admin/payments/:id/capture or POST /admin/payments/:id/refund (or POST /admin/payment-collections/:id/mark-as-paid) instead`,
    );
  }
  if (LOCKED_WORKFLOW_IDS.has(workflowId)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The workflow ${workflowId} can change links or the carts, payment collections and payment sessions that PayPal payments depend on; the plugin refuses to run it here`,
    );
  }
}
