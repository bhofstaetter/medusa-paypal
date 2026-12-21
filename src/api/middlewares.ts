import { defineMiddlewares } from '@medusajs/framework/http';
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { deletePaymentSessionsWorkflow } from '@medusajs/medusa/core-flows';

import { CHECK_LIMITS } from '../providers/paypal/call-budgets';
import { assertStoreSessionIsAllowed, withoutPaymentLinkTokens } from '../workflows/payment-links';
import {
  REFUND_BUSY_CODE,
  assertOrderPayPalPaymentIsCaptured,
  assertPayPalCaptureIsFull,
  assertPayPalHoldsNoPaymentOf,
  assertWorkflowIsNotLocked,
  deleteUnauthorizedPayPalSessionsOf,
  PAYPAL_PROVIDER_ID,
  findOrderIdOf,
  isOrderOfPaymentCanceled,
  payPalClientOf,
  paymentSessionDataWithCartDetails,
  recordCartFundingSource,
  refundPaymentExclusively,
  refundPaymentOfCanceledOrderWorkflow,
  restoreCollectionAmountOfCart,
  withCompletionOfCollectionLocked,
} from '../workflows/paypal-checkout';
import type { OrderEditTarget, PaymentHolder } from '../workflows/paypal-checkout';

const CaptureBody = z.object({ amount: z.number().optional() });
const PaymentRows = z.array(z.object({ provider_id: z.unknown().optional() }));
const CollectionRows = z.array(z.object({ cart: z.object({ id: z.unknown().optional() }).nullish() }));
const SessionBody = z.object({ provider_id: z.string(), data: z.record(z.string(), z.unknown()).optional() });
// what the refund of a canceled order takes from the request, after Medusa's authentication and body validator
export const RefundRequest = z.object({
  auth_context: z.object({ actor_id: z.string() }),
  validatedBody: z.object({
    amount: z.number().exactOptional(),
    refund_reason_id: z.string().exactOptional(),
    note: z.string().exactOptional(),
    idempotency_key: z.string().exactOptional(),
  }),
});

async function requireFullPayPalCapture(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const { amount } = CaptureBody.parse(req.validatedBody);
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  await assertPayPalCaptureIsFull(query, req.params['id'] ?? '', amount);
  next();
}

async function rejectPaymentLinkCollection(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const { provider_id: providerId } = SessionBody.parse(req.validatedBody);
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  await assertStoreSessionIsAllowed(query, req.params['id'] ?? '', providerId);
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

async function recordPayPalFundingSourceOfCart(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  const deps = {
    query: req.scope.resolve(ContainerRegistrationKeys.QUERY),
    locking: req.scope.resolve(Modules.LOCKING),
    payment: req.scope.resolve(Modules.PAYMENT),
    logger: req.scope.resolve(ContainerRegistrationKeys.LOGGER),
  };
  await recordCartFundingSource(deps, req.params['id'] ?? '', req.body);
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

const DELETE_COLLECTION_REFUSAL =
  'PayPal already holds a payment for this payment collection, so it cannot be deleted. Wait until Medusa records the payment (the buyer completes the payment link again or PayPal sends its webhook)';

const HELD_PAYMENT_CHECK_LIMITS = CHECK_LIMITS;

function rejectChangeWhilePayPalHoldsPayment(holder: PaymentHolder, refusal?: string) {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    const deps = {
      query: req.scope.resolve(ContainerRegistrationKeys.QUERY),
      paypal: payPalClientOf(req.scope, HELD_PAYMENT_CHECK_LIMITS),
      locking: req.scope.resolve(Modules.LOCKING),
    };
    await assertPayPalHoldsNoPaymentOf(deps, holder, req.params['id'] ?? '', refusal);
    next();
  };
}

// A cart change whose deletion of the PayPal session fails keeps the payment collection amount Medusa raised for it; the
// answer waits for the restore, so the buyer's next request (a new payment session) meets the cart total
function restoreCollectionAmountOfRefusedCartChange(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const deps = {
    query: req.scope.resolve(ContainerRegistrationKeys.QUERY),
    locking: req.scope.resolve(Modules.LOCKING),
    payment: req.scope.resolve(Modules.PAYMENT),
    logger: req.scope.resolve(ContainerRegistrationKeys.LOGGER),
  };
  // the error handler that answers a refusal sees other req.params
  const cartId = req.params['id'] ?? '';
  const end = res.end.bind(res);
  // while the end is held back a later answer (next(err) after the answer) may set status and headers and end again; the
  // held answer goes out with its own status and headers, the later end is ignored
  let held = false;
  // res.end has three overloads; the arguments pass through unchanged
  Object.assign(res, {
    end: (...args: unknown[]): unknown => {
      if (held) {
        return res;
      }
      if (res.statusCode < 400) {
        return Reflect.apply(end, res, args);
      }
      held = true;
      const { statusCode } = res;
      const headers = res.getHeaders();
      // the restore never rejects (a failed restore is logged); a throwing end must not become an unhandled rejection
      void restoreCollectionAmountOfCart(deps, cartId)
        .then((): unknown => {
          // a later answer that already wrote its head owns the response: end it without the held body
          if (res.headersSent) {
            return end();
          }
          res.statusCode = statusCode;
          for (const name of res.getHeaderNames()) {
            res.removeHeader(name);
          }
          for (const [name, value] of Object.entries(headers)) {
            if (value !== undefined) {
              res.setHeader(name, value);
            }
          }
          return Reflect.apply(end, res, args);
        })
        .catch((error: unknown) =>
          deps.logger.error(
            `[paypal] answer of a refused change of cart ${JSON.stringify(cartId)} failed: ${JSON.stringify(error instanceof Error ? `${error.name}: ${error.message}` : typeof error)}`,
          ),
        );
      return res;
    },
  });
  next();
}

// Every answer ends in res.end: json and send call it, and so does an error handler. "close" would fire before the end of
// the route if the client aborts, "finish" never fires on a socket that is already gone
function answeredOf(res: MedusaResponse): Promise<void> {
  return new Promise((resolve) => {
    const end = res.end.bind(res);
    // res.end has three overloads; the arguments pass through unchanged
    Object.assign(res, {
      end: (...args: unknown[]): unknown => {
        resolve();
        return Reflect.apply(end, res, args);
      },
    });
  });
}

async function lockCompletionUntilAnswered(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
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

// An admin refund takes no turn of the plugin's locks (it must not wait behind session jobs), but on Postgres it holds a
// pool connection (maximum 10) while it waits for its lock and runs: more at once are refused, the pool keeps room
const MAX_ADMIN_REFUNDS = 2;
let adminRefunds = 0;

// Medusa's route refunds and answers within the lock; it refuses canceled orders (credit line), there the plugin answers.
// Payments of other providers (and unknown ids) stay Medusa's alone
async function refundExclusivelyUntilAnswered(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const paymentId = req.params['id'] ?? '';
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY);
  const { data: payments } = await query.graph({
    entity: 'payment',
    fields: ['provider_id'],
    filters: { id: paymentId },
  });
  if (PaymentRows.parse(payments)[0]?.provider_id !== PAYPAL_PROVIDER_ID) {
    next();
    return;
  }
  if (adminRefunds >= MAX_ADMIN_REFUNDS) {
    res.status(409).json({
      code: REFUND_BUSY_CODE,
      type: MedusaError.Types.CONFLICT,
      message: `${MAX_ADMIN_REFUNDS} refunds of PayPal payments are already running or waiting in this server process, this refund was not started; retry in a few seconds, with the same idempotency key if you sent one`,
    });
    return;
  }
  adminRefunds++;
  const answered = answeredOf(res);
  try {
    await refundPaymentExclusively(
      req.scope.resolve(Modules.LOCKING),
      paymentId,
      async () => {
        // A caller that hung up while waiting for the lock never learns the outcome and may retry: start nothing
        if (res.destroyed) {
          return;
        }
        if (!(await isOrderOfPaymentCanceled(query, paymentId))) {
          next();
          await answered;
          return;
        }
        const { auth_context: auth, validatedBody } = RefundRequest.parse(req);
        await refundPaymentOfCanceledOrderWorkflow(req.scope).run({
          input: { payment_id: paymentId, created_by: auth.actor_id, ...validatedBody },
        });
        const { data } = await query.graph({
          entity: 'payment',
          fields: req.queryConfig.fields,
          filters: { id: paymentId },
        });
        const payment: unknown = data[0];
        res.status(200).json({ payment });
      },
      req.scope.resolve(ContainerRegistrationKeys.LOGGER),
    );
  } catch (error) {
    // Medusa's error handler replaces the text of every CONFLICT with a generic retry message
    if (!MedusaError.isMedusaError(error) || error.code !== REFUND_BUSY_CODE) {
      throw error;
    }
    res.status(409).json({ code: error.code, type: error.type, message: error.message });
  } finally {
    adminRefunds--;
  }
}

// From @medusajs/core-flows 2.24.1 createPaymentSessionsWorkflow locks the cart id itself while it deletes the old
// sessions (timeout 5 s); holding it here would make it fail. Medusa locks nothing for a collection without cart
async function lockCartlessCollectionUntilAnswered(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const { data } = await req.scope.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'payment_collection',
    fields: ['cart.id'],
    filters: { id: req.params['id'] ?? '' },
  });
  if (CollectionRows.parse(data)[0]?.cart?.id) {
    next();
    return;
  }
  await lockCompletionUntilAnswered(req, res, next);
}

function rejectLockedWorkflow(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  assertWorkflowIsNotLocked(req.params['workflow_id'] ?? '');
  next();
}

function rejectNewOrderPaymentCollection() {
  throw new MedusaError(
    MedusaError.Types.INVALID_DATA,
    'POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment',
  );
}

function hidePaymentLinkTokens(_req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  // Filtering req.queryConfig.fields is not enough: the default fields and fields queries include payment collections
  const send = res.json.bind(res);
  res.json = (body: unknown) => send(withoutPaymentLinkTokens(body));
  next();
}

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
    { matcher: '/admin/payments/:id/refund', methods: ['POST'], middlewares: [refundExclusivelyUntilAnswered] },
    {
      matcher: '/store/payment-collections/:id/payment-sessions',
      methods: ['POST'],
      middlewares: [
        rejectPaymentLinkCollection,
        lockCartlessCollectionUntilAnswered,
        rejectChangeWhilePayPalHoldsPayment('payment_collection'),
        bindPayPalCartDetails,
      ],
    },
    ...cartChangeRoutes.map(({ matcher, methods }) => ({
      matcher,
      methods: [...methods],
      middlewares: [rejectChangeWhilePayPalHoldsPayment('cart'), restoreCollectionAmountOfRefusedCartChange],
    })),
    {
      matcher: '/admin/payment-collections/:id/payment-sessions',
      methods: ['POST'],
      middlewares: [lockCartlessCollectionUntilAnswered, bindPayPalCartDetails],
    },
    {
      matcher: '/admin/payment-collections/:id/mark-as-paid',
      methods: ['POST'],
      middlewares: [lockCompletionUntilAnswered],
    },
    { matcher: '/store/carts/:id/complete', methods: ['POST'], middlewares: [recordPayPalFundingSourceOfCart] },
    { matcher: '/admin/workflows-executions/:workflow_id/run', methods: ['POST'], middlewares: [rejectLockedWorkflow] },
    {
      matcher: '/admin/workflows-executions/:workflow_id/steps/success',
      methods: ['POST'],
      middlewares: [rejectLockedWorkflow],
    },
    {
      matcher: '/admin/workflows-executions/:workflow_id/steps/failure',
      methods: ['POST'],
      middlewares: [rejectLockedWorkflow],
    },
    {
      matcher: '/admin/payment-collections/:id',
      methods: ['DELETE'],
      middlewares: [
        lockCompletionUntilAnswered,
        rejectChangeWhilePayPalHoldsPayment('payment_collection', DELETE_COLLECTION_REFUSAL),
      ],
    },
    { matcher: '/admin/payment-collections', methods: ['POST'], middlewares: [rejectNewOrderPaymentCollection] },
    // Medusa's store fields reach payment collections with their metadata only under carts and orders
    { matcher: '/store/carts*', middlewares: [hidePaymentLinkTokens] },
    { matcher: '/store/orders*', middlewares: [hidePaymentLinkTokens] },
    ...orderChangeRoutes.map(({ matcher, target }) => ({
      matcher,
      methods: ['POST' as const],
      middlewares: [requireCapturedPayPalPayment(target)],
    })),
  ],
});
