/* oxlint-disable typescript/no-unsafe-type-assertion, no-underscore-dangle -- the tests reach into Medusa's untyped internals (handlers_, dist files) */
// Guards against the INSTALLED Medusa: each test pins one detail of Medusa that the plugin relies on and that no
// public API promises. A failure here means Medusa changed; fix the plugin code that names the detail (see the notes).
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { asValue } from '@medusajs/framework/awilix';
import { getHttpResponseFromError } from '@medusajs/framework/http';
import { WorkflowManager } from '@medusajs/framework/orchestration';
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  PaymentCollectionStatus,
  PaymentSessionStatus,
  createMedusaContainer,
} from '@medusajs/framework/utils';
import { WorkflowResponse, createHook, createWorkflow } from '@medusajs/framework/workflows-sdk';
import * as coreFlows from '@medusajs/medusa/core-flows';
import { describe, expect, it, vi } from 'vitest';

import defineMiddlewares from '../api/middlewares';
import { CALL_LIMITS, MONEY_POST_LIMITS, WEBHOOK_LIMITS } from '../providers/paypal/lib/call-budgets';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRoot = dirname(nodeRequire.resolve('@medusajs/medusa/package.json'));
const coreFlowsRoot = dirname(createRequire(join(medusaRoot, 'package.json')).resolve('@medusajs/core-flows'));
const sourceOf = (path: string) => readFileSync(join(coreFlowsRoot, path), 'utf8');
const stepIdsOf = (workflowName: string) => [...(WorkflowManager.getWorkflow(workflowName)?.handlers_.keys() ?? [])];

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

  // The plugin refuses these workflows by id (authorized-payment-lock.ts); an id that changed would stay unguarded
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
    expect(WorkflowManager.getWorkflow('cancel-payment-collection')).toBeDefined();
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

  it('creates payment sessions without a lock of its own (middlewares.ts holds the cart id until the answer)', () => {
    // core-flows 2.24.1 added one on the cart id: it waits 5 s for the plugin's lock and fails, hence peer < 2.24.1
    expect(stepIdsOf('create-payment-sessions')).toContain('create-payment-session');
    expect(stepIdsOf('create-payment-sessions')).not.toContain('acquire-lock-step');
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

  it('runs a failing webhook 3 times in total unless the shop sets webhook_retries (call-budgets.ts WEBHOOK_LIMITS)', () => {
    expect(readFileSync(join(medusaRoot, 'dist/api/hooks/payment/[provider]/route.js'), 'utf8')).toContain(
      'attempts: options.webhook_retries || 3,',
    );
    expect(3 * WEBHOOK_LIMITS.budgetMs).toBe(180_000);
    expect(Math.max(CALL_LIMITS.budgetMs, MONEY_POST_LIMITS.budgetMs, WEBHOOK_LIMITS.budgetMs)).toBeLessThan(120_000);
  });

  it('cancelPaymentStep swallows the error of the provider (only a note: alertVoidFailed alerts before it and does not rely on this)', async () => {
    const error = vi.fn<(message: string) => void>();
    const container = createMedusaContainer();
    container.register(ContainerRegistrationKeys.LOGGER, asValue({ error }));
    container.register(Modules.PAYMENT, asValue({ cancelPayment: () => Promise.reject(new Error('provider down')) }));
    const cancel = createWorkflow('cancel', (input: { paymentIds: string }) => {
      coreFlows.cancelPaymentStep(input);
      return new WorkflowResponse(input);
    });

    await cancel(container).run({ input: { paymentIds: 'pay_1' } });

    expect(error.mock.calls).toStrictEqual([
      ['Error was thrown trying to cancel payment - pay_1 - Error: provider down'],
    ]);
  });
});

describe('names of Medusa that the plugin resolves by string', () => {
  it('keeps the container keys and the payment session statuses', () => {
    expect({
      locking: Modules.LOCKING,
      cache: Modules.CACHE,
      eventBus: Modules.EVENT_BUS,
      notification: Modules.NOTIFICATION,
      payment: Modules.PAYMENT,
      query: ContainerRegistrationKeys.QUERY,
      logger: ContainerRegistrationKeys.LOGGER,
      config: ContainerRegistrationKeys.CONFIG_MODULE,
    }).toStrictEqual({
      locking: 'locking',
      cache: 'cache',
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
  const lockConflict = 'Failed to acquire lock for key "cart_1"';

  it('the error handler replaces the text and code of every CONFLICT (admin route, conflict.ts)', () => {
    expect(
      getHttpResponseFromError(new MedusaError(MedusaError.Types.CONFLICT, lockConflict, 'own_code')),
    ).toStrictEqual({
      statusCode: 409,
      body: {
        code: 'invalid_state_error',
        type: 'conflict',
        message:
          'The request conflicted with another request. You may retry the request with the provided Idempotency-Key.',
      },
    });
  });

  it('the in-memory locking provider refuses with a plain Error, only the Redis one with a CONFLICT', async () => {
    const { InMemoryLockingProvider } = nodeRequire('@medusajs/locking/dist/providers/in-memory') as {
      InMemoryLockingProvider: new () => { acquire: (key: string) => Promise<void> };
    };
    const memory = new InMemoryLockingProvider();
    await memory.acquire('cart_1');
    const refused = await memory.acquire('cart_1').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(MedusaError.isMedusaError(refused)).toBe(false);
    expect((refused as Error).message).toBe(lockConflict);

    const { RedisLockingProvider } = nodeRequire('@medusajs/locking-redis/dist/services/redis-lock') as {
      RedisLockingProvider: new (deps: object, options: object) => { acquire: (key: string) => Promise<void> };
    };
    const redis = new RedisLockingProvider(
      { redisClient: { defineCommand: () => undefined, acquireLock: () => 0 } },
      {},
    );
    const conflict = await redis.acquire('cart_1').catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(MedusaError);
    expect({ type: (conflict as MedusaError).type, message: (conflict as MedusaError).message }).toStrictEqual({
      type: 'conflict',
      message: lockConflict,
    });
  });

  it('both locking providers end a too long wait with "Timed-out acquiring lock." (exclusive-refund.ts, conflict.ts)', async () => {
    type Waiting = { getTimeout: (seconds: number, token: object) => Promise<never> };
    const { InMemoryLockingProvider } = nodeRequire('@medusajs/locking/dist/providers/in-memory') as {
      InMemoryLockingProvider: new () => Waiting;
    };
    const { RedisLockingProvider } = nodeRequire('@medusajs/locking-redis/dist/services/redis-lock') as {
      RedisLockingProvider: new (deps: object, options: object) => Waiting;
    };
    const redis = new RedisLockingProvider({ redisClient: { defineCommand: () => undefined } }, {});

    await expect(new InMemoryLockingProvider().getTimeout(0.001, {})).rejects.toThrow(/^Timed-out acquiring lock\.$/);
    await expect(redis.getTimeout(0.001, {})).rejects.toMatchObject({
      type: 'conflict',
      message: 'Timed-out acquiring lock.',
    });
  });
});

const routeFileOf = (matcher: string) =>
  join(medusaRoot, 'dist/api', ...matcher.replace(/:(\w+)/g, '[$1]').split('/'), 'route.js');

describe('routes of Medusa that the plugin extends', () => {
  it('serves every middleware matcher of the plugin, for its methods, with the same parameter names', async () => {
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

  it('exports the refund route and its refetch helper as the plugin calls them', async () => {
    const route = (await import('@medusajs/medusa/api/admin/payments/[id]/refund/route')) as {
      POST: (...a: unknown[]) => unknown;
    };
    const helpers = (await import('@medusajs/medusa/api/admin/payments/helpers')) as {
      refetchPayment: (...a: unknown[]) => unknown;
    };
    expect([route.POST.length, helpers.refetchPayment.length]).toStrictEqual([2, 3]);
  });
});
