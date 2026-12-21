import type { ILockingModule, IPaymentModuleService, Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { refundPaymentWorkflow } from '@medusajs/medusa/core-flows';

import { DELETE_LIMITS } from '../../../providers/paypal/call-budgets';
import {
  PayPalApiError,
  errorMessageOf,
  formatAmount,
  pathId,
  recordedRefundKeyOf,
  voidAuthorization,
} from '../../../providers/paypal/client';
import type { PayPalAlert, PayPalClient, ReconcileRequest } from '../../../providers/paypal/client';
import {
  emitPayPalAlert,
  executeOnce,
  isOrderOfPaymentCanceled,
  payPalClientOf,
  refundPaymentExclusively,
  refundPaymentOfCanceledOrderWorkflow,
  withCompletionOfCollectionLocked,
} from '../../paypal-checkout';
import { flagOf } from '../env-flag';
import { REFUND_TOLERANCE, classify, canceledOrderVoidVerdictOf, paypalFactsOf, refundsToRecordOf } from './classify';
import {
  findPayPalSession,
  findPayPalSessionsByIds,
  findPayPalSessionsByPayPalIds,
  findPayPalSessionsToReconcile,
} from './sessions';
import { recordReconciliationRun } from './status';
import { changedSessionsOf } from './transaction-search';
import { PayPalOrderState } from './types';
import type { FindingKind, SessionState } from './types';
import { checkWebhookSubscription } from './webhook-subscription';

type Env = Record<string, string | undefined>;
type ReconcileRun = { container: MedusaContainer; client: PayPalClient; now: Date; autoVoid: boolean };

function holdingOrSettledCaptureOf(order: PayPalOrderState) {
  const { holdingCapture, settledCapture } = paypalFactsOf(order);
  return holdingCapture ?? settledCapture;
}

function authorizationReferenceOf(order: PayPalOrderState) {
  const { activeAuthorization } = paypalFactsOf(order);
  // An alert about a lost authorization has no active one left: name the last one PayPal lists
  return activeAuthorization?.id ?? order.purchase_units?.[0]?.payments?.authorizations?.at(-1)?.id ?? null;
}

function referencesOf(session: SessionState, order: PayPalOrderState) {
  const authorizationId = authorizationReferenceOf(order);
  const capture = holdingOrSettledCaptureOf(order);
  return {
    session_id: session.id,
    paypal_order_id: session.paypal_order_id,
    authorization_id: authorizationId,
    capture_id: capture?.id ?? null,
    payment_id: session.payment?.id ?? null,
    order_id: session.order_id,
  };
}

async function voidOrphanedAuthorization(container: MedusaContainer, session: SessionState, order: PayPalOrderState) {
  const { payment } = session;
  // before cancelPayment: a missing client must not leave a canceled Medusa payment with an open PayPal authorization
  const voider = payPalClientOf(container, DELETE_LIMITS);
  if (!voider) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'PayPal is not set up in medusa-config.ts');
  }
  if (payment && payment.canceled_at === null) {
    await container.resolve<IPaymentModuleService>(Modules.PAYMENT).cancelPayment(payment.id);
    return;
  }
  const authorizationId = paypalFactsOf(order).activeAuthorization?.id;
  if (authorizationId) {
    // under the completion lock: a call with a budget
    await voidAuthorization(voider, session.id, authorizationId);
  }
}

function openAmountOf(kind: FindingKind, session: SessionState, order: PayPalOrderState) {
  const facts = paypalFactsOf(order);
  const medusaRefunded = session.payment?.refunded_amount ?? 0;
  if (kind === 'refund-missing-at-paypal') {
    return medusaRefunded - facts.refundedAmount;
  }
  return openCapturedAmountOf(kind, order, facts);
}

function openCapturedAmountOf(
  kind: FindingKind,
  order: PayPalOrderState,
  { refundedAmount, settledCapture }: ReturnType<typeof paypalFactsOf>,
) {
  const heldValue = holdingOrSettledCaptureOf(order)?.amount?.value;
  if (kind === 'capture-after-cancel' && heldValue !== undefined) {
    return Number(heldValue) - refundedAmount;
  }
  return kind === 'canceled-order-not-refunded'
    ? Number(settledCapture?.amount?.value ?? 0) - refundedAmount
    : undefined;
}

function findingAlertOf(
  kind: FindingKind,
  session: SessionState,
  order: PayPalOrderState,
  open = openAmountOf(kind, session, order),
): PayPalAlert {
  const currencyCode = (
    session.payment?.currency_code ?? holdingOrSettledCaptureOf(order)?.amount?.currency_code
  )?.toUpperCase();
  const amount =
    open === undefined || currencyCode === undefined
      ? holdingOrSettledCaptureOf(order)?.amount
      : { currency_code: currencyCode, value: formatAmount(Math.max(open, 0), currencyCode) };
  return { kind, reference: session.id, ids: referencesOf(session, order), amount };
}

async function alertFinding(
  container: MedusaContainer,
  kind: FindingKind,
  session: SessionState,
  order: PayPalOrderState,
) {
  container
    .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
    .error(`[paypal] ALERT reconciliation ${kind} ${JSON.stringify(referencesOf(session, order))}`);
  await emitPayPalAlert(container, findingAlertOf(kind, session, order));
}

async function releaseAuthorizationOfCanceledOrder(
  { container, now, autoVoid }: ReconcileRun,
  session: SessionState,
  order: PayPalOrderState,
) {
  const kind = 'canceled-order-authorization-open';
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const fresh = await findPayPalSession(container.resolve(ContainerRegistrationKeys.QUERY), session.id).catch(
    () => undefined,
  );
  if (!fresh) {
    return alertFinding(container, kind, session, order);
  }
  const verdict = canceledOrderVoidVerdictOf(fresh, order, now);
  if (!classify(fresh, order, now).includes(kind) || verdict === 'wait') {
    logger.info(`[paypal] reconciliation leaves session ${session.id} to the next run: ${kind} is not settled yet`);
    return undefined;
  }
  if (verdict === 'report' || !fresh.payment || !autoVoid) {
    return alertFinding(container, kind, session, order);
  }
  try {
    await container.resolve<IPaymentModuleService>(Modules.PAYMENT).cancelPayment(fresh.payment.id);
    logger.info(
      `[paypal] reconciliation voided authorization ${referencesOf(session, order).authorization_id} of session ${session.id}: its order is canceled`,
    );
  } catch (error) {
    logger.error(
      `[paypal] reconciliation could not void the authorization of session ${session.id}: ${errorMessageOf(error)}`,
    );
    return alertFinding(container, kind, session, order);
  }
  return undefined;
}

async function recordExternalRefunds(container: MedusaContainer, session: SessionState, order: PayPalOrderState) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const paymentId = session.payment?.id ?? '';
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  let recordedTotal = 0;
  for (const refund of refundsToRecordOf(session, order)) {
    const amount = Number(refund.amount?.value ?? 0);
    try {
      // oxlint-disable-next-line no-await-in-loop -- each booking changes the payment's totals and runs sequentially
      await refundPaymentExclusively(
        container.resolve(Modules.LOCKING),
        paymentId,
        async () => {
          const orderCanceled = await isOrderOfPaymentCanceled(query, paymentId);
          const recordRefund = orderCanceled ? refundPaymentOfCanceledOrderWorkflow : refundPaymentWorkflow;
          return recordRefund(container).run({
            input: {
              payment_id: paymentId,
              amount,
              idempotency_key: recordedRefundKeyOf(refund.id, refund.amount?.value),
              note: `PayPal refund ${refund.id} recorded from PayPal`,
            },
          });
        },
        logger,
      );
      recordedTotal += amount;
      logger.info(
        `[paypal] reconciliation recorded PayPal refund ${refund.id} of ${refund.amount?.value} ${refund.amount?.currency_code} on payment ${paymentId}`,
      );
    } catch (error) {
      logger.warn(
        `[paypal] reconciliation could not record PayPal refund ${refund.id} on payment ${paymentId}: ${errorMessageOf(error)}`,
      );
    }
  }
  return recordedTotal;
}

async function alertVoidDisabled(container: MedusaContainer, session: SessionState, order: PayPalOrderState) {
  container
    .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
    .error(
      `[paypal] ALERT reconciliation authorization-void-disabled ${JSON.stringify(referencesOf(session, order))}: no Medusa order exists, PAYPAL_RECONCILIATION_AUTO_VOID=false keeps the authorization`,
    );
  await emitPayPalAlert(container, {
    ...findingAlertOf('authorization-without-order', session, order),
    kind: 'authorization-void-disabled',
  });
}

async function voidAuthorizationWithoutOrder(
  { container, now }: ReconcileRun,
  session: SessionState,
  order: PayPalOrderState,
) {
  const kind = 'authorization-without-order';
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const references = referencesOf(session, order);
  // completeCartWorkflow holds this lock while it turns the authorization into an order
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const locking = container.resolve<ILockingModule>(Modules.LOCKING);
  const voided = await withCompletionOfCollectionLocked({ query, locking }, session.payment_collection_id, async () => {
    const current = (await findPayPalSession(query, session.id)) ?? session;
    if (!classify(current, order, now).includes(kind)) {
      return false;
    }
    await voidOrphanedAuthorization(container, current, order);
    return true;
  });
  if (!voided) {
    return;
  }
  logger.info(
    `[paypal] reconciliation voided authorization ${references.authorization_id} of session ${session.id}: no Medusa order exists`,
  );
  await emitPayPalAlert(container, findingAlertOf(kind, session, order));
}

async function recordRefundsMissingInMedusa(
  container: MedusaContainer,
  session: SessionState,
  order: PayPalOrderState,
) {
  const kind = 'refund-not-recorded';
  const references = referencesOf(session, order);
  const recordedTotal = await recordExternalRefunds(container, session, order);
  const stillMissing = paypalFactsOf(order).refundedAmount - (session.payment?.refunded_amount ?? 0) - recordedTotal;
  if (stillMissing > REFUND_TOLERANCE) {
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .error(`[paypal] ALERT reconciliation ${kind} ${JSON.stringify(references)}`);
    await emitPayPalAlert(container, findingAlertOf(kind, session, order, stillMissing));
  }
}

async function actOnFinding(kind: FindingKind, run: ReconcileRun, session: SessionState, order: PayPalOrderState) {
  const { container, autoVoid } = run;
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const references = referencesOf(session, order);
  if (kind === 'authorization-without-order' && !autoVoid) {
    await alertVoidDisabled(container, session, order);
  } else if (kind === 'authorization-without-order') {
    await voidAuthorizationWithoutOrder(run, session, order);
  } else if (kind === 'authorization-uncaptured' || kind === 'authorization-uncaptured-payment-link') {
    logger.warn(
      `[paypal] Payment ${references.payment_id} is still not captured; PayPal's 3-day honor period ends soon, capture it in Medusa admin or it can no longer be collected (the authorization expires after 29 days)`,
    );
    await emitPayPalAlert(container, findingAlertOf(kind, session, order));
  } else if (kind === 'authorization-expiring' || kind === 'authorization-expiring-payment-link') {
    logger.warn(
      `[paypal] Payment ${references.payment_id} is still not captured and its authorization expires within a day; capture it in Medusa admin now or it can no longer be collected`,
    );
    await emitPayPalAlert(container, findingAlertOf(kind, session, order));
  } else if (kind === 'refund-not-recorded') {
    await recordRefundsMissingInMedusa(container, session, order);
  } else if (kind === 'canceled-order-authorization-open') {
    await releaseAuthorizationOfCanceledOrder(run, session, order);
  } else {
    await alertFinding(container, kind, session, order);
  }
}

function readPayPalOrder(client: PayPalClient, paypalOrderId: string) {
  return client.request('get order', 'GET', `/v2/checkout/orders/${pathId('order', paypalOrderId)}`, {
    schema: PayPalOrderState,
  });
}

// Against an admin action during the run and a stale PayPal response; Medusa first, then PayPal already shows what was booked
async function settledFindingsOf(
  { container, client, now }: ReconcileRun,
  session: SessionState,
  paypalOrderId: string,
  order: PayPalOrderState,
) {
  const findings = classify(session, order, now);
  if (findings.length === 0) {
    return { findings, session, order };
  }
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const current = (await findPayPalSession(query, session.id).catch(() => undefined)) ?? session;
  const currentOrder = (await readPayPalOrder(client, paypalOrderId).catch(() => undefined)) ?? order;
  return {
    findings: classify(current, currentOrder, now).filter((kind) => findings.includes(kind)),
    session: current,
    order: currentOrder,
  };
}

async function reconcileSessionNow(run: ReconcileRun, session: SessionState) {
  const { container, client } = run;
  try {
    if (session.paypal_order_id === null) {
      return;
    }
    const order = await readPayPalOrder(client, session.paypal_order_id);
    const settled = await settledFindingsOf(run, session, session.paypal_order_id, order);
    for (const kind of settled.findings) {
      // oxlint-disable-next-line no-await-in-loop -- the actions of one session build on each other
      await actOnFinding(kind, run, settled.session, settled.order);
    }
  } catch (error) {
    const orderNotFound = error instanceof PayPalApiError && error.httpStatus === 404;
    const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
    logger[orderNotFound ? 'warn' : 'error'](
      `[paypal] reconciliation failed for session ${session.id}: ${errorMessageOf(error)}`,
    );
  }
}

// The shortest wait of execute (the Postgres provider waits at least 1 s): a lock that is still taken means skip
const SKIP_AFTER_SECONDS = 1;

async function reconcileSession(run: ReconcileRun, session: SessionState) {
  const { container } = run;
  // Only the plugin takes this key: execute, so a restart mid-run leaves no row that blocks the session on Postgres
  await executeOnce(
    container.resolve<ILockingModule>(Modules.LOCKING),
    `paypal-reconciliation:${session.id}`,
    () => reconcileSessionNow(run, session),
    { timeout: SKIP_AFTER_SECONDS, logger: container.resolve<Logger>(ContainerRegistrationKeys.LOGGER) },
  );
}

// Bounded, so that PayPal's rate limit is not hit; the client still honors 429 and Retry-After
// Fewer than PayPal's limit would allow: the plugin runs at most this many chains of locked jobs in a process
// (MAX_CHAINS in execute-once.ts), as with the Postgres locking provider each pins a connection of the pool
const PARALLEL_SESSIONS = 2;

async function forEachBounded<T>(items: T[], work: (item: T) => Promise<void>) {
  // One iterator for all workers: each takes the next item when it is done
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) {
      // oxlint-disable-next-line no-await-in-loop -- sequential within a worker
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_SESSIONS, items.length) }, worker));
}

const RUN_LOCK = 'paypal-reconciliation';
const REMOVED_FLAG = 'PAYPAL_TRANSACTION_SEARCH';
let removedFlagLogged = false;

function autoVoidOf(container: MedusaContainer, env: Env) {
  if (env[REMOVED_FLAG] !== undefined && !removedFlagLogged) {
    removedFlagLogged = true;
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .info(
        `[paypal] ${REMOVED_FLAG} no longer has an effect: reconciliation always uses Transaction Search and only reports transactions of unknown payment sessions; remove the variable`,
      );
  }
  return flagOf('PAYPAL_RECONCILIATION_AUTO_VOID', env.PAYPAL_RECONCILIATION_AUTO_VOID) !== false;
}

export async function reconcilePayPalPayments(container: MedusaContainer, env: Env, now = new Date()) {
  const client = payPalClientOf(container);
  if (!client) {
    return;
  }
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const autoVoid = autoVoidOf(container, env);
  const locking = container.resolve<ILockingModule>(Modules.LOCKING);
  // Only the plugin takes this key: execute, so a restart mid-run leaves no row that stops every later run on Postgres
  const outcome = await executeOnce(
    locking,
    RUN_LOCK,
    async () => {
      let succeeded = false;
      try {
        await checkWebhookSubscription(container, client, now);
        const changed = await changedSessionsOf(container, client, now);
        const selected = await findPayPalSessionsToReconcile(container.resolve(ContainerRegistrationKeys.QUERY), now);
        const sessions = [...new Map([...selected, ...changed].map((session) => [session.id, session])).values()];
        await forEachBounded(sessions, (session) => reconcileSession({ container, client, now, autoVoid }, session));
        succeeded = true;
      } finally {
        await recordReconciliationRun(container, now, succeeded);
      }
    },
    { timeout: SKIP_AFTER_SECONDS, logger, unlimited: true },
  );
  if ('busy' in outcome) {
    logger.warn(`[paypal] reconciliation skipped: the previous run is still going (${errorMessageOf(outcome.busy)})`);
  }
}

// For a webhook whose change Medusa does not book: reconciles the sessions it names right away
export async function reconcilePayPalSessionsOf(
  container: MedusaContainer,
  request: ReconcileRequest,
  env: Env,
  now = new Date(),
) {
  const client = payPalClientOf(container);
  if (!client) {
    return;
  }
  const autoVoid = autoVoidOf(container, env);
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  let sessions: SessionState[];
  try {
    const named = await findPayPalSessionsByIds(query, request.session_ids);
    const referenced = await findPayPalSessionsByPayPalIds(query, request.paypal_ids);
    sessions = [...new Map([...named, ...referenced].map((session) => [session.id, session])).values()];
  } catch (error) {
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .error(`[paypal] reconciliation failed for webhook ${JSON.stringify(request)}: ${errorMessageOf(error)}`);
    return;
  }
  await forEachBounded(sessions, (session) => reconcileSession({ container, client, now, autoVoid }, session));
}
