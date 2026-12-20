import { WorkflowManager } from '@medusajs/framework/orchestration';
import {
  capturePaymentStepId,
  capturePaymentWorkflowId,
  confirmClaimRequestWorkflowId,
  confirmDraftOrderEditWorkflowId,
  confirmExchangeRequestWorkflowId,
  confirmOrderEditRequestWorkflowId,
  confirmReturnReceiveWorkflowId,
  confirmReturnRequestWorkflowId,
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  markPaymentCollectionAsPaidId,
  processPaymentWorkflowId,
  refundPaymentAndRecreatePaymentSessionWorkflowId,
  refundPaymentStepId,
  refundPaymentWorkflowId,
  refundPaymentsStepId,
  refundPaymentsWorkflowId,
  requestDraftOrderEditId,
} from '@medusajs/medusa/core-flows';
import { describe, expect, it } from 'vitest';

import { assertWorkflowIsNotLocked } from '../index';
import { REFUND_OF_CANCELED_ORDER_WORKFLOW_ID } from '../lib/canceled-order-refund';

const PAYMENT_COLLECTION_CHANGES = [
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  'cancel-payment-collection',
  // the plugin captures in full and refunds through its own routes only
  capturePaymentStepId,
  refundPaymentStepId,
  refundPaymentsStepId,
  capturePaymentWorkflowId,
  refundPaymentWorkflowId,
  refundPaymentsWorkflowId,
];

const LOCKED_WORKFLOW_IDS = [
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
  capturePaymentWorkflowId,
  refundPaymentWorkflowId,
  refundPaymentsWorkflowId,
  'refund-captured-payments-workflow', // core-flows does not export its id
  refundPaymentAndRecreatePaymentSessionWorkflowId,
  processPaymentWorkflowId,
  markPaymentCollectionAsPaidId,
  REFUND_OF_CANCELED_ORDER_WORKFLOW_ID,
];

const workflowsChangingPaymentCollections = () =>
  [...WorkflowManager.getWorkflows()].flatMap(([id, workflow]) => {
    // oxlint-disable-next-line no-underscore-dangle -- Medusa legt den Step-Baum eines Workflows nur in flow_ ab
    const flow = JSON.stringify(workflow.flow_);
    return PAYMENT_COLLECTION_CHANGES.some((step) => id === step || flow.includes(step)) ? [id] : [];
  });

const isLocked = (workflowId: string) => {
  try {
    assertWorkflowIsNotLocked(workflowId);
    return false;
  } catch {
    return true;
  }
};

describe('locked workflows follow Medusa', () => {
  it('rejects every core-flows workflow that changes an order payment collection', () => {
    expect(workflowsChangingPaymentCollections().filter((id) => !isLocked(id))).toEqual([]);
  });

  it('locks only ids that Medusa or the plugin still registers', () => {
    expect(LOCKED_WORKFLOW_IDS.filter((id) => !WorkflowManager.getWorkflows().has(id) || !isLocked(id))).toEqual([]);
  });

  it.each([capturePaymentWorkflowId, refundPaymentsWorkflowId, markPaymentCollectionAsPaidId])(
    'names the route to use for the money workflow %s',
    (id) => {
      expect(() => assertWorkflowIsNotLocked(id)).toThrow(/\/admin\/payments\/:id\/(capture|refund)/);
    },
  );
});
