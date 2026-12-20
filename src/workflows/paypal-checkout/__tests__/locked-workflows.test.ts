import { WorkflowManager } from '@medusajs/framework/orchestration';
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
import { describe, expect, it } from 'vitest';

import { assertWorkflowIsNotLocked } from '../index';

const PAYMENT_COLLECTION_CHANGES = [
  createOrUpdateOrderPaymentCollectionWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  'cancel-payment-collection',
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

  it('locks only ids that Medusa still registers', () => {
    expect(LOCKED_WORKFLOW_IDS.filter((id) => !WorkflowManager.getWorkflows().has(id) || !isLocked(id))).toEqual([]);
  });
});
