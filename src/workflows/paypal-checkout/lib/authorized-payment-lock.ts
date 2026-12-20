import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import {
  capturePaymentWorkflowId,
  confirmClaimRequestWorkflowId,
  confirmDraftOrderEditWorkflowId,
  confirmExchangeRequestWorkflowId,
  confirmOrderEditRequestWorkflowId,
  confirmReturnReceiveWorkflowId,
  confirmReturnRequestWorkflowId,
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  refundPaymentWorkflowId,
  requestDraftOrderEditId,
} from '@medusajs/medusa/core-flows';

import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
type OrderPayment = { provider_id: string; captured_at?: string | Date | null; canceled_at?: string | Date | null };

export type OrderEditTarget = 'order' | 'order_claim' | 'order_exchange' | 'return';

export async function findOrderIdOf(query: Query, target: OrderEditTarget, id: string): Promise<string | undefined> {
  if (target === 'order') {
    return id;
  }
  const { data } = await query.graph({ entity: target, fields: ['order_id'], filters: { id } });
  return data[0]?.order_id ?? undefined;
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
  const payments = (data[0]?.payment_collections ?? []).flatMap(
    (collection: { payments?: (OrderPayment | null)[] } | null) => collection?.payments ?? [],
  );
  const onlyAuthorized = payments.some(
    (payment: OrderPayment | null) =>
      payment?.provider_id === PAYPAL_PROVIDER_ID && !payment.captured_at && !payment.canceled_at,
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
  // the plugin's own routes guard these: full capture only, exclusive refund route
  capturePaymentWorkflowId,
  refundPaymentWorkflowId,
]);

export function assertWorkflowIsNotLocked(workflowId: string): void {
  if (LOCKED_WORKFLOW_IDS.has(workflowId)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The workflow ${workflowId} can cancel a PayPal authorization or open a payment collection outside the payment link; use the dedicated admin route instead`,
    );
  }
}
