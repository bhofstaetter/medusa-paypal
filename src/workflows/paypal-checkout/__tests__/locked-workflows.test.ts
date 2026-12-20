import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { WorkflowManager } from '@medusajs/framework/orchestration';
import {
  authorizePaymentSessionForOrderWorkflowId,
  cancelOrderWorkflowId,
  capturePaymentStepId,
  capturePaymentWorkflowId,
  confirmClaimRequestWorkflowId,
  confirmDraftOrderEditWorkflowId,
  confirmExchangeRequestWorkflowId,
  confirmOrderEditRequestWorkflowId,
  confirmReturnReceiveWorkflowId,
  confirmReturnRequestWorkflowId,
  createOrUpdateOrderPaymentCollectionWorkflowId,
  completeCartWorkflowId,
  createCartWorkflowId,
  createOrderPaymentCollectionWorkflowId,
  createPaymentSessionsWorkflowId,
  deleteOrderPaymentCollectionsId,
  deletePaymentSessionsWorkflowId,
  markPaymentCollectionAsPaidId,
  processPaymentWorkflowId,
  refreshCartPromotionAdjustmentsWorkflowId,
  refundPaymentAndRecreatePaymentSessionWorkflowId,
  refundPaymentStepId,
  refundPaymentWorkflowId,
  refundPaymentsStepId,
  refundPaymentsWorkflowId,
  requestDraftOrderEditId,
  updatePaymentSessionClientDataWorkflowId,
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
  // run directly they skip the completion lock of the routes and may delete a session PayPal is charging
  createPaymentSessionsWorkflowId,
  deletePaymentSessionsWorkflowId,
  deleteOrderPaymentCollectionsId,
];

// Cancelling an order voids or refunds on purpose (docs/admin.md "Cancel"); the admin cancel route runs this same
// workflow, so locking its id here would protect nothing
const OPEN_ON_PURPOSE = new Set([cancelOrderWorkflowId]);

// Every workflow core-flows defines in these folders, read from its dist files: only cart/ and line-item/ write the cart
// module (2.24.1 and 2.25.0, besides the generic create-/delete-entities steps that create-cart-credit-lines runs, which
// is why a scan by step name missed it), payment-collection/ and payment/ hold the session and payment workflows
const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRoot = dirname(nodeRequire.resolve('@medusajs/medusa/package.json'));
const coreFlowsDist = dirname(createRequire(join(medusaRoot, 'package.json')).resolve('@medusajs/core-flows'));
const CART_AND_PAYMENT_WORKFLOWS = [
  ...new Set(
    ['cart', 'line-item', 'payment-collection', 'payment'].flatMap((domain) => {
      const folder = join(coreFlowsDist, domain, 'workflows');
      return readdirSync(folder)
        .filter((file) => file.endsWith('.js'))
        .flatMap((file): unknown[] => Object.values(nodeRequire(join(folder, file))))
        .flatMap((exported) => {
          // an exported workflow is a function with getName(); ids, steps and helpers are not
          const name: unknown =
            typeof exported === 'function' && 'getName' in exported && typeof exported.getName === 'function'
              ? exported.getName()
              : undefined;
          return typeof name === 'string' ? [name] : [];
        });
    }),
  ),
];

// these change no cart a PayPal payment may be held for: they only read, refuse a cart that has a collection already
// (create-payment-collection-for-cart), start with no sessions (create-cart), run the plugin's checks themselves
// (complete-cart, update-payment-session-client-data, authorize-payment-session-for-order, see below) or edit refund reasons
const OPEN_CART_AND_PAYMENT_WORKFLOWS = new Set([
  authorizePaymentSessionForOrderWorkflowId,
  completeCartWorkflowId,
  'confirm-item-inventory',
  createCartWorkflowId,
  'create-payment-collection-for-cart',
  'create-refund-reasons-workflow',
  'delete-refund-reasons-workflow',
  'get-variant-items-with-prices-workflow',
  'list-shipping-options-for-cart',
  'list-shipping-options-for-cart-with-pricing',
  'update-refund-reasons',
  updatePaymentSessionClientDataWorkflowId,
]);

const workflowsRunning = (seeds: string[]) => {
  const flows = [...WorkflowManager.getWorkflows()].map(
    // oxlint-disable-next-line no-underscore-dangle -- Medusa legt den Step-Baum eines Workflows nur in flow_ ab
    ([id, workflow]) => [id, JSON.stringify(workflow.flow_)] as const,
  );
  const found = new Set(seeds);
  // a nested workflow shows up as <id>-as-step, so follow the ids until nothing new turns up; a bare id may be a step of
  // the same name (update-cart-promotions), so only the seeds match bare
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, flow] of flows) {
      if (
        !found.has(id) &&
        [...found].some(
          (known) => flow.includes(`"${known}-as-step"`) || (seeds.includes(known) && flow.includes(`"${known}"`)),
        )
      ) {
        found.add(id);
        grew = true;
      }
    }
  }
  return flows.map(([id]) => id).filter((id) => found.has(id));
};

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
    expect(
      workflowsRunning(PAYMENT_COLLECTION_CHANGES).filter((id) => !OPEN_ON_PURPOSE.has(id) && !isLocked(id)),
    ).toEqual([]);
  });

  // Run directly, a cart workflow skips the held check of the cart routes; when deletePayment then refuses because
  // PayPal holds the money, Medusa keeps the raised collection amount (measured on 2.24.1, integration-tests/checkout)
  it('rejects every core-flows workflow that deletes payment sessions, except create-cart', () => {
    const deleting = workflowsRunning([deletePaymentSessionsWorkflowId]);

    expect(deleting.toSorted((a, b) => a.localeCompare(b))).toEqual([
      'add-shipping-method-to-cart',
      'add-to-cart',
      'create-cart',
      'create-payment-sessions',
      'delete-line-items',
      'delete-payment-sessions',
      'mark-payment-collection-as-paid',
      'refresh-cart-items',
      'refresh-payment-collection-for-cart',
      'refund-payment-and-recreate-payment-session',
      'transfer-cart-customer',
      'update-cart',
      'update-cart-promotions',
      'update-line-item-in-cart',
      'update-tax-lines',
    ]);
    expect(deleting.filter((id) => id !== createCartWorkflowId && !isLocked(id))).toEqual([]);
  });

  // Run directly, any of them skips the held check of the cart routes; a credit line, a shipping refresh or new tax lines
  // change the total of a cart whose PayPal capture answer was lost, and the capture webhook then cannot complete it
  it('rejects every core-flows workflow of carts, line items, payment sessions and payments, except the open ones', () => {
    expect(
      CART_AND_PAYMENT_WORKFLOWS.filter((id) => !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id) && !isLocked(id)),
    ).toEqual([]);
  });

  it('rejects every core-flows workflow that runs a locked cart or payment workflow', () => {
    const locked = CART_AND_PAYMENT_WORKFLOWS.filter((id) => !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id));
    expect(
      workflowsRunning(locked).filter(
        (id) => !OPEN_ON_PURPOSE.has(id) && !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id) && !isLocked(id),
      ),
    ).toEqual([]);
  });

  it('reads the cart and payment workflows from core-flows, and keeps open only ids it still defines', () => {
    expect(CART_AND_PAYMENT_WORKFLOWS).toEqual(
      expect.arrayContaining(['create-cart-credit-lines', 'delete-line-items', 'create-payment-sessions']),
    );
    expect([...OPEN_CART_AND_PAYMENT_WORKFLOWS].filter((id) => !CART_AND_PAYMENT_WORKFLOWS.includes(id))).toEqual([]);
  });

  // a new cart has no payment sessions yet, so there is nothing to delete
  it('leaves create-cart runnable', () => {
    expect(isLocked(createCartWorkflowId)).toBe(false);
  });

  // it deletes no session, but changes the adjustments and totals of a cart whose PayPal payment may be held, without
  // refreshing the collection and without the held check of the cart routes
  it('rejects refresh-cart-promotion-adjustments', () => {
    expect(isLocked(refreshCartPromotionAdjustmentsWorkflowId)).toBe(true);
  });

  it('locks only ids that Medusa or the plugin still registers', () => {
    expect(LOCKED_WORKFLOW_IDS.filter((id) => !WorkflowManager.getWorkflows().has(id) || !isLocked(id))).toEqual([]);
  });

  // complete-cart runs the plugin's validate hook itself and skips only the funding-source middleware, whose "paid with"
  // is informational; the other two refuse or ignore a PayPal session (see integration-tests/payment-link.test.ts)
  it.each([
    completeCartWorkflowId,
    authorizePaymentSessionForOrderWorkflowId,
    updatePaymentSessionClientDataWorkflowId,
  ])('leaves %s runnable', (id) => {
    expect(isLocked(id)).toBe(false);
  });

  // no admin route runs create-cart-credit-lines, so the text names no route
  it.each([
    createPaymentSessionsWorkflowId,
    deletePaymentSessionsWorkflowId,
    deleteOrderPaymentCollectionsId,
    'create-cart-credit-lines',
  ])('says that %s can change a cart, a payment collection or a session while PayPal may hold money', (id) => {
    expect(() => assertWorkflowIsNotLocked(id)).toThrow(
      `The workflow ${id} can change a cart, a payment collection or a payment session while PayPal may hold money for it; the plugin refuses to run it here`,
    );
  });

  it.each([capturePaymentWorkflowId, refundPaymentsWorkflowId, markPaymentCollectionAsPaidId])(
    'names the route to use for the money workflow %s',
    (id) => {
      expect(() => assertWorkflowIsNotLocked(id)).toThrow(/\/admin\/payments\/:id\/(capture|refund)/);
    },
  );

  it('leaves cancel-order runnable on purpose', () => {
    expect(isLocked(cancelOrderWorkflowId)).toBe(false);
  });

  it('finds cancel-order through the nested refund workflow, so the scan really recurses', () => {
    expect(workflowsRunning(PAYMENT_COLLECTION_CHANGES)).toContain(cancelOrderWorkflowId);
  });

  it('knows every payment step of cancel-order, so a new money step in Medusa shows up here', () => {
    // oxlint-disable-next-line no-underscore-dangle -- Medusa legt den Step-Baum eines Workflows nur in flow_ ab
    const flow = JSON.stringify(WorkflowManager.getWorkflow(cancelOrderWorkflowId)?.flow_);
    const paymentActions = [...flow.matchAll(/"action":"([^"]*)"/g)]
      .map(([, action]) => action)
      .filter((action) => /payment|refund|capture/.test(action ?? ''));
    expect(paymentActions).toEqual([
      'refund-captured-payments-workflow-as-step',
      'cancel-payment-step',
      'get-refunded-payment-refunds',
      'create-order-refund-credit-lines-as-step',
      'update-payment-collection',
    ]);
  });
});
