import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';

import { WorkflowManager } from '@medusajs/framework/orchestration';
import { z } from '@medusajs/framework/zod';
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

// Every workflow core-flows defines in the folders of carts, line items, payment sessions and payments, in common/ (whose
// link and entity workflows write whatever their input names, e.g. dismiss-link the link of a cart to its collection),
// and in any other workflow file that names the cart module or a payment collection id (the order collection workflows)
const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRoot = dirname(nodeRequire.resolve('@medusajs/medusa/package.json'));
const coreFlowsDist = dirname(createRequire(join(medusaRoot, 'package.json')).resolve('@medusajs/core-flows'));
const CART_OR_PAYMENT_COLLECTION = /Modules\.CART\b|payment_collection_id/;
const SCANNED_DOMAINS = new Set(['cart', 'line-item', 'payment-collection', 'payment', 'common']);
const ModuleExports = z.record(z.string(), z.unknown());
const filesOf = (kind: 'steps' | 'workflows') =>
  readdirSync(coreFlowsDist).flatMap((domain) => {
    const folder = join(coreFlowsDist, domain, kind);
    return existsSync(folder)
      ? readdirSync(folder)
          .filter((file) => file.endsWith('.js'))
          .map((file) => ({ domain, path: join(folder, file), source: readFileSync(join(folder, file), 'utf8') }))
      : [];
  });
const CART_AND_PAYMENT_WORKFLOWS = [
  ...new Set(
    filesOf('workflows')
      .filter(({ domain, source }) => SCANNED_DOMAINS.has(domain) || CART_OR_PAYMENT_COLLECTION.test(source))
      .flatMap(({ path }) => Object.values(ModuleExports.parse(nodeRequire(path))))
      .flatMap((exported) => {
        // an exported workflow is a function with getName(); ids, steps and helpers are not
        const name: unknown =
          typeof exported === 'function' && 'getName' in exported && typeof exported.getName === 'function'
            ? Reflect.apply(exported.getName, exported, [])
            : undefined;
        return typeof name === 'string' ? [name] : [];
      }),
  ),
];
// Every step file of the cart, line item, payment session and payment folders, so a step that only names Modules.PAYMENT
// (update-payment-collection, delete-payment-sessions, cancel/capture/refund) counts, minus these, which write no cart,
// payment collection, session or payment: validate-*, get-*, list-*, find-*, retrieve-*, confirm-* and prepare-* (it only
// queries, order previews run it) read or refuse; find-or-create-customer writes customers and reserve-inventory
// reservations; the refund reason and account holder
// steps change no cart, collection, session or PayPal payment (a refund reason is a label, an account holder is customer
// data at the provider and only create-payment-session, which is locked, runs them)
const READ_ONLY_OR_UNRELATED_STEP_FILE =
  /^(validate|get|list|find|retrieve|confirm|prepare)-|^reserve-inventory|refund-reasons|account-holder|^index\.js$/;
const STEP_FILES = filesOf('steps').filter(
  ({ domain, path }) =>
    ['cart', 'line-item', 'payment', 'payment-collection'].includes(domain) &&
    !READ_ONLY_OR_UNRELATED_STEP_FILE.test(basename(path)),
);
const stepIdsOf = (source: string) =>
  Array.from(
    source.matchAll(/^exports\.\w+Id = "([^"]+)"|^exports\.\w+ = \(0, \w+\.createStep\)\("([^"]+)"/gm),
    ([, exported, inline]) => exported ?? inline ?? '',
  );
const CART_OR_PAYMENT_COLLECTION_STEPS = STEP_FILES.flatMap(({ source }) => stepIdsOf(source));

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

// they run create-link only for links of product variants to inventory items (create-product-variants.js:14-21, 161): a
// variant is no payment data, and the link is fixed in Medusa's code, not taken from the caller's input
const LINK_PRODUCTS_ONLY = new Set([
  'create-product-variants',
  'create-products',
  'batch-product-variants',
  'batch-products',
  'import-products',
]);

const LINK_WORKFLOW_CALL = /(createLinks|batchLinks|updateLinks|dismissLinks)Workflow/;

const workflowManager: unknown = WorkflowManager;
const callWorkflowManager = (method: 'getWorkflow' | 'getWorkflows', ...args: string[]): unknown => {
  const call: unknown = typeof workflowManager === 'function' ? Reflect.get(workflowManager, method) : undefined;
  return typeof call === 'function' ? Reflect.apply(call, workflowManager, args) : undefined;
};
const RegisteredWorkflow = z.object({ flow_: z.unknown() });
const registeredWorkflows = () => z.map(z.string(), RegisteredWorkflow).parse(callWorkflowManager('getWorkflows'));

const workflowsRunning = (seeds: string[]) => {
  const flows = [...registeredWorkflows()].map(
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
  // change the total of a cart whose PayPal capture answer was lost, and dismissing the link of the cart to its collection
  // leaves the capture webhook no cart: either way it cannot complete the cart
  it('rejects every core-flows workflow that writes carts, payment collections or links, except the open ones', () => {
    expect(
      CART_AND_PAYMENT_WORKFLOWS.filter((id) => !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id) && !isLocked(id)),
    ).toEqual([]);
  });

  it('rejects every core-flows workflow that runs a locked cart or payment workflow', () => {
    const locked = CART_AND_PAYMENT_WORKFLOWS.filter((id) => !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id));
    expect(
      workflowsRunning(locked).filter(
        (id) =>
          !OPEN_ON_PURPOSE.has(id) &&
          !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id) &&
          !LINK_PRODUCTS_ONLY.has(id) &&
          !isLocked(id),
      ),
    ).toEqual([]);
  });

  // a workflow elsewhere that runs a cart or payment collection step without naming the module itself
  it('rejects every workflow that runs a core-flows step writing a cart or a payment collection, except the open ones', () => {
    const withStep = [...registeredWorkflows()]
      .filter(([, workflow]) =>
        // oxlint-disable-next-line no-underscore-dangle -- Medusa legt den Step-Baum eines Workflows nur in flow_ ab
        CART_OR_PAYMENT_COLLECTION_STEPS.some((step) => JSON.stringify(workflow.flow_).includes(`"${step}"`)),
      )
      .map(([id]) => id);
    // a parent that runs such a workflow as a nested step writes the same cart or collection
    const running = workflowsRunning(withStep);

    expect(CART_OR_PAYMENT_COLLECTION_STEPS).toEqual(
      expect.arrayContaining([
        'update-carts',
        'update-line-items-with-selector',
        'create-line-items-step',
        'create-payment-session',
        'update-payment-collection',
        'delete-payment-sessions',
      ]),
    );
    expect(running).toEqual(expect.arrayContaining(['update-cart', 'complete-cart', 'create-payment-sessions']));
    expect(
      running.filter((id) => !OPEN_ON_PURPOSE.has(id) && !OPEN_CART_AND_PAYMENT_WORKFLOWS.has(id) && !isLocked(id)),
    ).toEqual([]);
  });

  // a file whose id the pattern misses (update-line-items-with-selector is exported as ...StepWithSelectorId) would
  // silently drop its step from the scan
  it('finds a step id in every step file it scans', () => {
    expect(STEP_FILES.filter(({ source }) => stepIdsOf(source).length === 0).map(({ path }) => basename(path))).toEqual(
      [],
    );
  });

  it('lets the product workflows run link workflows only for variants and inventory items', () => {
    const linking = filesOf('workflows').filter(
      ({ domain, source }) => domain === 'product' && LINK_WORKFLOW_CALL.test(source),
    );

    expect(linking.map(({ path }) => basename(path))).toEqual(['create-product-variants.js']);
    expect(new Set(linking[0]?.source.match(/Modules\.[A-Z_]+/g))).toEqual(
      new Set(['Modules.PRODUCT', 'Modules.INVENTORY']),
    );
  });

  it('reads the cart and payment workflows from core-flows, and keeps open only ids it still defines', () => {
    expect(CART_AND_PAYMENT_WORKFLOWS).toEqual(
      expect.arrayContaining([
        'create-cart-credit-lines',
        'delete-line-items',
        'create-payment-sessions',
        'dismiss-link',
        'create-order-payment-collection',
      ]),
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
    expect(LOCKED_WORKFLOW_IDS.filter((id) => !registeredWorkflows().has(id) || !isLocked(id))).toEqual([]);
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
  ])('says that %s can change links or the data PayPal payments depend on', (id) => {
    expect(() => assertWorkflowIsNotLocked(id)).toThrow(
      `The workflow ${id} can change links or the carts, payment collections and payment sessions that PayPal payments depend on; the plugin refuses to run it here`,
    );
  });

  it.each([capturePaymentWorkflowId, refundPaymentsWorkflowId, markPaymentCollectionAsPaidId])(
    'names the route to use for the money workflow %s',
    (id) => {
      expect(() => assertWorkflowIsNotLocked(id)).toThrow(/\/admin\/payments\/:id\/(capture|refund)/);
    },
  );

  // the block is total: the middleware sees only the ID, so it also refuses links that have nothing to do with a payment
  it.each(['create-link', 'update-link', 'dismiss-link', 'batch-links'])(
    'refuses the link workflow %s for any link',
    (id) => {
      expect(() => assertWorkflowIsNotLocked(id)).toThrow(/can change links or the carts/);
    },
  );

  it('leaves cancel-order runnable on purpose', () => {
    expect(isLocked(cancelOrderWorkflowId)).toBe(false);
  });

  it('finds cancel-order through the nested refund workflow, so the scan really recurses', () => {
    expect(workflowsRunning(PAYMENT_COLLECTION_CHANGES)).toContain(cancelOrderWorkflowId);
  });

  it('knows every payment step of cancel-order, so a new money step in Medusa shows up here', () => {
    const cancelOrder = RegisteredWorkflow.optional().parse(callWorkflowManager('getWorkflow', cancelOrderWorkflowId));
    // oxlint-disable-next-line no-underscore-dangle -- Medusa legt den Step-Baum eines Workflows nur in flow_ ab
    const flow = JSON.stringify(cancelOrder?.flow_);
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
