import { defineMiddlewares } from '@medusajs/framework/http';
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { createOrderPaymentCollectionWorkflowId, deletePaymentSessionsWorkflow } from '@medusajs/medusa/core-flows';

import { PayPalClient } from '../providers/paypal/client';
import { assertCollectionIsOfCartCheckout } from '../workflows/payment-links';
import {
  assertOrderPayPalPaymentIsCaptured,
  assertPayPalCaptureIsFull,
  assertPayPalHoldsNoPaymentOf,
  assertWorkflowIsNotLocked,
  deleteUnauthorizedPayPalSessionsOf,
  findOrderIdOf,
  paymentSessionDataWithCartDetails,
  withCompletionOfCollectionLocked,
} from '../workflows/paypal-checkout';
import type { OrderEditTarget, PaymentHolder } from '../workflows/paypal-checkout';

const CaptureBody = z.object({ amount: z.number().optional() });
const SessionBody = z.object({ provider_id: z.string(), data: z.record(z.string(), z.unknown()).optional() });

async function requireFullPayPalCapture(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const { amount } = CaptureBody.parse(req.validatedBody);
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  await assertPayPalCaptureIsFull(query, req.params['id'] ?? '', amount);
  next();
}

async function rejectPaymentLinkCollection(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  await assertCollectionIsOfCartCheckout(query, req.params['id'] ?? '');
  next();
}

async function bindPayPalCartDetails(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const { provider_id: providerId, data: clientData } = SessionBody.parse(req.validatedBody);
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  const data = await paymentSessionDataWithCartDetails(query, req.params['id'] ?? '', providerId, clientData);
  // the store route reads req.body, the admin route req.validatedBody
  req.body = { ...SessionBody.parse(req.body), data };
  req.validatedBody = { ...SessionBody.parse(req.validatedBody), data };
  next();
}

function requireCapturedPayPalPayment(target: OrderEditTarget) {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
    const orderId = await findOrderIdOf(query, target, req.params['id'] ?? '');
    if (orderId) {
      await assertOrderPayPalPaymentIsCaptured(query, orderId);
      await deleteUnauthorizedPayPalSessionsOf(
        {
          query,
          locking: req.scope.resolve(Modules.LOCKING),
          deleteSessions: (ids) => deletePaymentSessionsWorkflow(req.scope).run({ input: { ids } }),
        },
        orderId,
      );
    }
    next();
  };
}

// Der Client des Providers liegt im Container des Payment-Moduls; dieser behält sein Token über Requests hinweg
const HELD_PAYMENT_CHECK_LIMITS = { timeoutMs: 5000, retries: 0 };
let heldPaymentClient: PayPalClient | undefined;

function heldPaymentPayPalClient() {
  const { PAYPAL_CLIENT_ID = '', PAYPAL_CLIENT_SECRET = '', PAYPAL_ENVIRONMENT } = process.env;
  const environment = PAYPAL_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  heldPaymentClient ??= new PayPalClient(
    PAYPAL_CLIENT_ID,
    PAYPAL_CLIENT_SECRET,
    environment,
    HELD_PAYMENT_CHECK_LIMITS,
  );
  return heldPaymentClient;
}

function rejectChangeWhilePayPalHoldsPayment(holder: PaymentHolder) {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    const deps = { query: req.scope.resolve(ContainerRegistrationKeys.QUERY), paypal: heldPaymentPayPalClient() };
    await assertPayPalHoldsNoPaymentOf(deps, holder, req.params['id'] ?? '');
    next();
  };
}

function answeredOf(res: MedusaResponse): Promise<void> {
  return new Promise((resolve) => {
    const send = res.json.bind(res);
    res.json = (body: unknown) => {
      resolve();
      return send(body);
    };
  });
}

async function lockCompletionUntilAnswered(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  // Route und Fehlerbehandlung antworten per res.json; "close" käme bei Abbruch durch den Client vor dem Ende der Route
  const answered = answeredOf(res);
  const deps = {
    query: req.scope.resolve(ContainerRegistrationKeys.QUERY),
    locking: req.scope.resolve(Modules.LOCKING),
  };
  await withCompletionOfCollectionLocked(deps, req.params['id'] ?? '', async () => {
    next();
    await answered;
  });
}

function rejectLockedWorkflow(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  assertWorkflowIsNotLocked(req.params['workflow_id'] ?? '');
  next();
}

function rejectNewOrderPaymentCollection(_req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  assertWorkflowIsNotLocked(createOrderPaymentCollectionWorkflowId);
  next();
}

const StoreOrderBody = z.looseObject({ order: z.looseObject({}) });

function withoutPaymentCollections(body: unknown): unknown {
  const parsed = StoreOrderBody.safeParse(body);
  if (!parsed.success) {
    return body;
  }
  const { payment_collections: _hidden, ...order } = parsed.data.order;
  return { ...parsed.data, order };
}

function hidePaymentLinkFromStoreOrders(_req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  // filtering req.queryConfig.fields is not enough: getOrderDetailWorkflow always adds payment_collections.*
  const send = res.json.bind(res);
  res.json = (body: unknown) => send(withoutPaymentCollections(body));
  next();
}

const storeOrderRoutes = [
  { matcher: '/store/orders/:id', method: 'GET' },
  { matcher: '/store/orders/:id/transfer/request', method: 'POST' },
  { matcher: '/store/orders/:id/transfer/cancel', method: 'POST' },
  { matcher: '/store/orders/:id/transfer/accept', method: 'POST' },
  { matcher: '/store/orders/:id/transfer/decline', method: 'POST' },
  { matcher: '/store/carts/:id/complete', method: 'POST' },
] as const;

const orderChangeRoutes = [
  { matcher: '/admin/order-edits/:id/confirm', target: 'order' },
  { matcher: '/admin/draft-orders/:id/edit/confirm', target: 'order' },
  { matcher: '/admin/draft-orders/:id/edit/request', target: 'order' },
  { matcher: '/admin/claims/:id/request', target: 'order_claim' },
  { matcher: '/admin/exchanges/:id/request', target: 'order_exchange' },
  { matcher: '/admin/returns/:id/request', target: 'return' },
  { matcher: '/admin/returns/:id/receive/confirm', target: 'return' },
] as const;

const cartChangeRoutes = [
  { matcher: '/store/carts/:id', methods: ['POST'] },
  { matcher: '/store/carts/:id/line-items', methods: ['POST'] },
  { matcher: '/store/carts/:id/line-items/:line_id', methods: ['POST', 'DELETE'] },
  { matcher: '/store/carts/:id/promotions', methods: ['POST', 'DELETE'] },
  { matcher: '/store/carts/:id/shipping-methods', methods: ['POST'] },
  { matcher: '/store/carts/:id/taxes', methods: ['POST'] },
  { matcher: '/store/carts/:id/customer', methods: ['POST'] },
] as const;

export default defineMiddlewares({
  routes: [
    { matcher: '/admin/payments/:id/capture', methods: ['POST'], middlewares: [requireFullPayPalCapture] },
    {
      matcher: '/store/payment-collections/:id/payment-sessions',
      methods: ['POST'],
      middlewares: [
        rejectPaymentLinkCollection,
        lockCompletionUntilAnswered,
        rejectChangeWhilePayPalHoldsPayment('payment_collection'),
        bindPayPalCartDetails,
      ],
    },
    ...cartChangeRoutes.map(({ matcher, methods }) => ({
      matcher,
      methods: [...methods],
      middlewares: [rejectChangeWhilePayPalHoldsPayment('cart')],
    })),
    {
      matcher: '/admin/payment-collections/:id/payment-sessions',
      methods: ['POST'],
      middlewares: [lockCompletionUntilAnswered, bindPayPalCartDetails],
    },
    {
      matcher: '/admin/payment-collections/:id/mark-as-paid',
      methods: ['POST'],
      middlewares: [lockCompletionUntilAnswered],
    },
    { matcher: '/admin/workflows-executions/:workflow_id/run', methods: ['POST'], middlewares: [rejectLockedWorkflow] },
    { matcher: '/admin/payment-collections', methods: ['POST'], middlewares: [rejectNewOrderPaymentCollection] },
    ...storeOrderRoutes.map(({ matcher, method }) => ({
      matcher,
      methods: [method],
      middlewares: [hidePaymentLinkFromStoreOrders],
    })),
    ...orderChangeRoutes.map(({ matcher, target }) => ({
      matcher,
      methods: ['POST' as const],
      middlewares: [requireCapturedPayPalPayment(target)],
    })),
  ],
});
