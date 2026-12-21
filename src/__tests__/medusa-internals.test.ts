/* oxlint-disable typescript/no-unsafe-type-assertion, no-underscore-dangle -- the tests reach into Medusa's untyped internals (handlers_, dist files) */
// Guards against the INSTALLED Medusa: each test pins one detail of Medusa that the plugin relies on and that no
// public API promises. A failure here means Medusa changed; fix the plugin code that names the detail (see the notes).
import { Console } from 'node:console';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';

import { getHttpResponseFromError } from '@medusajs/framework/http';
import { logger } from '@medusajs/framework/logger';
import { WorkflowManager } from '@medusajs/framework/orchestration';
import type { WorkflowDefinition } from '@medusajs/framework/orchestration';
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  PaymentCollectionStatus,
  PaymentSessionStatus,
} from '@medusajs/framework/utils';
import { WorkflowResponse, createHook, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';
import * as coreFlows from '@medusajs/medusa/core-flows';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import defineMiddlewares, { RefundRequest } from '../api/middlewares';
import { CALL_LIMITS, MONEY_POST_LIMITS, WEBHOOK_LIMITS } from '../providers/paypal/call-budgets';
import { containerOf } from '../workflows/payment-links/_testing';
import { eventBusOf, inMemoryLocking } from '../workflows/paypal-reconciliation/_testing';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRoot = dirname(nodeRequire.resolve('@medusajs/medusa/package.json'));
const coreFlowsRoot = dirname(createRequire(join(medusaRoot, 'package.json')).resolve('@medusajs/core-flows'));
const sourceOf = (path: string) => readFileSync(join(coreFlowsRoot, path), 'utf8');
type WorkflowRegistry = { getWorkflow: (id: string) => WorkflowDefinition | undefined };
const isWorkflowRegistry = (value: unknown): value is WorkflowRegistry =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  'getWorkflow' in value &&
  typeof value.getWorkflow === 'function';
const manager: unknown = WorkflowManager;
const workflowOf = (id: string) => {
  if (!isWorkflowRegistry(manager)) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'WorkflowManager has no getWorkflow');
  }
  return manager.getWorkflow(id);
};
const stepIdsOf = (workflowName: string) => [...(workflowOf(workflowName)?.handlers_.keys() ?? [])];

const LOG_LINE = z.object({ level: z.string(), message: z.string() });
function loggerOutputOfTest() {
  const lines: z.infer<typeof LOG_LINE>[] = [];
  const stdout = new Writable({
    decodeStrings: false,
    write: (line: string, _encoding, done) => {
      lines.push(LOG_LINE.parse(JSON.parse(line)));
      done();
    },
  });
  vi.stubGlobal('console', new Console(stdout));
  onTestFinished(() => void vi.unstubAllGlobals());
  return lines;
}

describe('exports of @medusajs/medusa/core-flows that the plugin imports', () => {
  it.each([
    'acquireLockStep',
    'addOrderTransactionStep',
    'cancelPaymentStep',
    'emitEventStep',
    'refundPaymentStep',
    'releaseLockStep',
    'useQueryGraphStep',
    'useRemoteQueryStep',
  ])('%s is a step', (name) => {
    expect(typeof (coreFlows as Record<string, unknown>)[name]).toBe('function');
  });

  it.each([
    'completeCartWorkflow',
    'createOrderPaymentCollectionWorkflow',
    'createPaymentSessionsWorkflow',
    'deletePaymentSessionsWorkflow',
    'processPaymentWorkflow',
    'refundPaymentWorkflow',
  ])('%s is a workflow with run and runAsStep', (name) => {
    const workflow = (coreFlows as Record<string, unknown>)[name] as (c: unknown) => { run: unknown };
    expect(typeof workflow).toBe('function');
    expect(typeof workflow({}).run).toBe('function');
    expect(typeof (workflow as unknown as { runAsStep: unknown }).runAsStep).toBe('function');
  });

  it('keeps the ids of the workflows the plugin locks', () => {
    expect({
      createOrUpdateOrderPaymentCollectionWorkflowId: coreFlows.createOrUpdateOrderPaymentCollectionWorkflowId,
      createOrderPaymentCollectionWorkflowId: coreFlows.createOrderPaymentCollectionWorkflowId,
      confirmOrderEditRequestWorkflowId: coreFlows.confirmOrderEditRequestWorkflowId,
      confirmClaimRequestWorkflowId: coreFlows.confirmClaimRequestWorkflowId,
      confirmExchangeRequestWorkflowId: coreFlows.confirmExchangeRequestWorkflowId,
      confirmReturnRequestWorkflowId: coreFlows.confirmReturnRequestWorkflowId,
      confirmReturnReceiveWorkflowId: coreFlows.confirmReturnReceiveWorkflowId,
      confirmDraftOrderEditWorkflowId: coreFlows.confirmDraftOrderEditWorkflowId,
      requestDraftOrderEditId: coreFlows.requestDraftOrderEditId,
    }).toStrictEqual({
      createOrUpdateOrderPaymentCollectionWorkflowId: 'create-or-update-order-payment-collection',
      createOrderPaymentCollectionWorkflowId: 'create-order-payment-collection',
      confirmOrderEditRequestWorkflowId: 'confirm-order-edit-request',
      confirmClaimRequestWorkflowId: 'confirm-claim-request',
      confirmExchangeRequestWorkflowId: 'confirm-exchange-request',
      confirmReturnRequestWorkflowId: 'confirm-return-request',
      confirmReturnReceiveWorkflowId: 'confirm-return-receive',
      confirmDraftOrderEditWorkflowId: 'confirm-draft-order-edit',
      requestDraftOrderEditId: 'request-draft-order-edit',
    });
    expect(workflowOf('cancel-payment-collection')).toBeDefined();
  });
});

describe('workflow hooks and step ids of Medusa', () => {
  it('declares the hooks of complete-cart; the plugin takes validate', () => {
    expect(Object.keys(coreFlows.completeCartWorkflow.hooks)).toStrictEqual([
      'validate',
      'beforePaymentAuthorization',
      'orderCreated',
    ]);
    expect(stepIdsOf('complete-cart')).toEqual(
      expect.arrayContaining(['acquire-lock-step', 'validate', 'release-lock-step']),
    );
  });

  it('hands the validate hook the cart (complete-cart-validation.ts reads args[0].cart)', () => {
    expect(sourceOf('cart/workflows/complete-cart.js')).toMatch(
      /createHook\)?\(\s*"validate",\s*\{\s*input,\s*cart: cartData\.data,?\s*\}\)/,
    );
  });

  it('allows one handler per hook (the plugin keeps its own list for shops)', () => {
    const hooked = createWorkflow('hooked', (input: { id: string }) => {
      const hook = createHook('check', { input });
      return new WorkflowResponse(input, { hooks: [hook] });
    });
    hooked.hooks.check(() => undefined);
    expect(() => hooked.hooks.check(() => undefined)).toThrow(
      'Cannot define multiple hook handlers for the check hook',
    );
  });

  it('builds refund-payment from the steps refund-payment-of-canceled-order copies, plus the credit line it leaves out', () => {
    expect(stepIdsOf('refund-payment-workflow')).toEqual(
      expect.arrayContaining([
        'use-query-graph-step',
        'refund-payment-step',
        'add-order-transaction',
        'create-order-refund-credit-lines-as-step',
        'emit-event-step',
      ]),
    );
  });

  it('deletes sessions in delete-payment-sessions with a validation step after the delete', () => {
    expect(stepIdsOf('delete-payment-sessions')).toStrictEqual([
      'delete-payment-sessions',
      'validate-deleted-payment-sessions',
    ]);
  });

  it('locks the cart id for 10 s in create-payment-sessions while it deletes the old sessions (middlewares.ts, call-budgets.ts)', () => {
    expect(sourceOf('payment-collection/workflows/create-payment-session.js')).toMatch(
      /entity: "cart_payment_collection",[\s\S]*key: cartPaymentCollections\[0\]\?\.cart_id,[\s\S]*acquireLockStep\)\(\{\s*key: lock\.key,\s*ownerId: lock\.ownerId,\s*timeout: 5,\s*ttl: 10,\s*\}\);[\s\S]*deletePaymentSessionsWorkflow\.runAsStep\([\s\S]*releaseLockStep\)\(\{\s*key: lock\.key,/,
    );
    expect(stepIdsOf('create-payment-sessions')).toEqual(
      expect.arrayContaining(['acquire-lock-step', 'delete-payment-sessions-as-step', 'release-lock-step']),
    );
  });

  it('locks the cart id in complete-cart and process-payment for 120 s (completion-lock.ts, call-budgets.ts)', () => {
    expect(sourceOf('cart/workflows/complete-cart.js')).toMatch(
      /acquireLockStep\)?\(\{\s*key: input\.id,\s*timeout: THIRTY_SECONDS,\s*ttl: TWO_MINUTES,/,
    );
    expect(sourceOf('payment/workflows/process-payment.js')).toMatch(
      /key: cartId,\s*timeout: THIRTY_SECONDS,\s*ttl: TWO_MINUTES,/,
    );
    expect(sourceOf('cart/workflows/complete-cart.js')).toMatch(/const TWO_MINUTES = 60 \* 2;/);
    expect(stepIdsOf('process-payment-workflow')).toEqual(
      expect.arrayContaining(['acquire-lock-step', 'release-lock-step']),
    );
  });

  it('runs a failing webhook 3 times in total unless the shop sets webhook_retries; one request ends inside the 120 s lock (call-budgets.ts)', () => {
    expect(readFileSync(join(medusaRoot, 'dist/api/hooks/payment/[provider]/route.js'), 'utf8')).toContain(
      'attempts: options.webhook_retries || 3,',
    );
    expect(Math.max(CALL_LIMITS.budgetMs, MONEY_POST_LIMITS.budgetMs, WEBHOOK_LIMITS.budgetMs)).toBeLessThan(120_000);
  });

  it('cancels a payment with its id as idempotency_key, and the failed creation of one without a key', () => {
    const payment = createRequire(join(medusaRoot, 'package.json')).resolve('@medusajs/payment');
    const source = readFileSync(join(dirname(payment), 'services/payment-module.js'), 'utf8');
    expect(source).toMatch(
      /payment = await this\.authorizePaymentSession_\([^)]*\);\s*\}\s*catch \(error\) \{\s*await this\.paymentProviderService_\.cancelPayment\(session\.provider_id, \{\s*data,\s*context: \{\s*idempotency_key: payment\?\.id,\s*\.\.\.context,\s*\},/,
    );
    expect(source).toMatch(
      /async cancelPayment\(paymentId, sharedContext\) \{[\s\S]{0,200}?cancelPayment\(payment\.provider_id, \{\s*data: payment\.data,\s*context: \{\s*idempotency_key: payment\.id,\s*\},/,
    );
    const callsThatAuthorizeASession = readdirSync(coreFlowsRoot, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.js'))
      .flatMap((file) => Array.from(sourceOf(file).matchAll(/authorizePaymentSessionStep\)\(\{([^}]*)\}/g)));
    const callsWhoseContextOverridesTheKey = callsThatAuthorizeASession.filter(([, args]) =>
      args?.includes('idempotency_key'),
    );
    expect(callsThatAuthorizeASession.length).toBeGreaterThanOrEqual(6);
    expect(callsWhoseContextOverridesTheKey).toEqual([]);
  });

  it('cancelPaymentStep swallows the error of the provider (only a note: alertVoidFailed alerts before it and does not rely on this)', async () => {
    const logged = loggerOutputOfTest();
    const container = containerOf({
      [ContainerRegistrationKeys.LOGGER]: logger,
      [Modules.PAYMENT]: { cancelPayment: () => Promise.reject(new Error('provider down')) },
    });
    const cancel = createWorkflow('cancel', (input: { paymentIds: string }) => {
      coreFlows.cancelPaymentStep(input);
      return new WorkflowResponse(input);
    });

    await cancel(container).run({ input: { paymentIds: 'pay_1' } });

    expect(logged).toStrictEqual([
      { level: 'error', message: 'Error was thrown trying to cancel payment - pay_1 - Error: provider down' },
    ]);
  });
});

describe('names of Medusa that the plugin resolves by string', () => {
  it('keeps the container keys and the payment session statuses', () => {
    expect({
      locking: Modules.LOCKING,
      caching: Modules.CACHING,
      eventBus: Modules.EVENT_BUS,
      notification: Modules.NOTIFICATION,
      payment: Modules.PAYMENT,
      query: ContainerRegistrationKeys.QUERY,
      logger: ContainerRegistrationKeys.LOGGER,
      config: ContainerRegistrationKeys.CONFIG_MODULE,
    }).toStrictEqual({
      locking: 'locking',
      caching: 'caching',
      eventBus: 'event_bus',
      notification: 'notification',
      payment: 'payment',
      query: 'query',
      logger: 'logger',
      config: 'configModule',
    });
    // the status checks of the payment links and stale-sessions.ts use these enum members
    expect(Object.values(PaymentCollectionStatus).toSorted()).toStrictEqual([
      'authorized',
      'awaiting',
      'canceled',
      'completed',
      'failed',
      'not_paid',
      'partially_authorized',
      'partially_captured',
    ]);
    // collections.ts sorts sessions by these strings
    expect(Object.values(PaymentSessionStatus).toSorted()).toStrictEqual([
      'authorized',
      'canceled',
      'captured',
      'error',
      'pending',
      'pending_authorization',
      'requires_more',
    ]);
  });
});

describe('errors of Medusa', () => {
  it('the error handler replaces the text and code of every CONFLICT (admin route, conflict.ts)', () => {
    expect(getHttpResponseFromError(new MedusaError(MedusaError.Types.CONFLICT, 'busy', 'own_code'))).toStrictEqual({
      statusCode: 409,
      body: {
        code: 'invalid_state_error',
        type: 'conflict',
        message:
          'The request conflicted with another request. You may retry the request with the provided Idempotency-Key.',
      },
    });
  });

  it('the in-memory locking provider words a lock it did not get in time as the log tests expect (reconcile.test.ts, webhook-trigger.test.ts)', async () => {
    const locking = inMemoryLocking();
    await locking.acquire('key');

    await expect(locking.execute('key', () => Promise.resolve(), { timeout: 0.01 })).rejects.toThrow(
      /^Timed-out acquiring lock\.$/,
    );
  });

  it('the in-memory locking provider words a lock that is taken as the log tests expect (completion-lock.test.ts, funding-source.test.ts, held-payment-lock.assert.test.ts, held-payment-lock.restore.test.ts)', async () => {
    const locking = inMemoryLocking();
    await locking.acquire('key');

    await expect(locking.acquire('key')).rejects.toThrow(/^Failed to acquire lock for key "key"$/);
  });

  it('refund-payment words a refund above the captured amount as the log test expects (checkout.refunds.from-paypal.test.ts)', async () => {
    const validateRefund = createWorkflow(
      'validate-refund',
      (input: Parameters<typeof coreFlows.validateRefundPaymentExceedsCapturedAmountStep>[0]) => {
        coreFlows.validateRefundPaymentExceedsCapturedAmountStep(input);
        return new WorkflowResponse(input);
      },
    );
    const payment = {
      id: 'pay_1',
      amount: 1,
      currency_code: 'eur',
      provider_id: 'pp_1',
      payment_collection_id: 'pay_col_1',
    };

    await expect(validateRefund(containerOf({})).run({ input: { payment, refundAmount: 2 } })).rejects.toThrow(
      /^You are not allowed to refund more than the captured amount$/,
    );
    expect(stepIdsOf('refund-payment-workflow')).toContain('validate-refund-payment-exceeds-captured-amount');
  });
});

describe('modules of Medusa that the tests load', () => {
  it('the logger writes each entry as one JSON line with level and message to the global console, also the line the local event bus logs per event (providers/paypal/_testing.ts)', async () => {
    const logged = loggerOutputOfTest();

    await eventBusOf([], undefined).emit({ name: 'paypal.alert', data: {} });

    await vi.waitFor(() =>
      expect(logged).toStrictEqual([{ level: 'info', message: 'Processing paypal.alert which has 1 subscribers' }]),
    );
  });

  it('MedusaModule.bootstrap makes one instance per declaration, so each test has its own locks (medusa-modules.ts)', async () => {
    const [locking, other] = [inMemoryLocking(), inMemoryLocking()];
    await locking.acquire('key');

    await expect(locking.acquire('key')).rejects.toThrow('key');
    await expect(other.acquire('key')).resolves.toBeUndefined();
  });
});

const routeFileOf = (matcher: string) =>
  join(medusaRoot, 'dist/api', ...matcher.replace(/:(\w+)/g, '[$1]').split('/'), 'route.js');

describe('routes of Medusa that the plugin extends', () => {
  it('serves every middleware matcher of the plugin, for its methods, with the same parameter names', () => {
    const { routes } = defineMiddlewares as unknown as { routes: { matcher: string; methods?: string[] }[] };
    const missing = routes.flatMap(({ matcher, methods = [] }) => {
      const file = routeFileOf(matcher);
      const source = existsSync(file) ? readFileSync(file, 'utf8') : '';
      return methods
        .filter((method) => !new RegExp(`exports\\.${method} = `).test(source))
        .map((method) => `${method} ${matcher}`);
    });
    expect(routes.length).toBeGreaterThan(20);
    expect(missing).toStrictEqual([]);
  });

  it('validates the refund body with the keys the refund of a canceled order passes on (middlewares.ts)', () => {
    const { AdminCreatePaymentRefund } = nodeRequire(join(medusaRoot, 'dist/api/admin/payments/validators.js')) as {
      AdminCreatePaymentRefund: { shape: object };
    };
    expect(Object.keys(RefundRequest.shape.validatedBody.shape).toSorted()).toStrictEqual(
      Object.keys(AdminCreatePaymentRefund.shape).toSorted(),
    );
  });

  it('hides the payment-link token on every store route whose fields reach a payment collection (middlewares.ts)', () => {
    const storeRoot = join(medusaRoot, 'dist/api/store');
    const files = readdirSync(storeRoot, { recursive: true, encoding: 'utf8' });
    const read = (file: string) => readFileSync(join(storeRoot, file), 'utf8');
    // Store routes take their fields from the query config of their area; metadata comes along with *payment_collection(s)
    const reaching = files
      .filter((file) => file.endsWith('query-config.js') && /payment_collections?\b/.test(read(file)))
      .map((file) => `/store/${dirname(file)}`);
    const { routes } = defineMiddlewares as unknown as {
      routes: { matcher: string; middlewares: { name: string }[] }[];
    };
    const hiding = routes
      .filter(({ middlewares }) => middlewares.some(({ name }) => name === 'hidePaymentLinkTokens'))
      .map(({ matcher }) => matcher);
    const covered = (path: string) =>
      hiding.some((matcher) => (matcher.endsWith('*') ? path.startsWith(matcher.slice(0, -1)) : path === matcher));
    const exposed = files
      .filter((file) => file.endsWith('route.js'))
      .map((file) => `/store/${dirname(file).replace(/\[(\w+)\]/g, ':$1')}`)
      .filter((path) => reaching.some((area) => path.startsWith(area)))
      .filter((path) => !covered(path));
    expect({ reaching: reaching.toSorted(), exposed }).toStrictEqual({
      reaching: ['/store/carts', '/store/orders'],
      exposed: [],
    });
    // the payment-collection routes answer with the collection itself and allow no metadata field
    expect(read('payment-collections/query-config.js')).not.toContain('metadata');
  });
});
