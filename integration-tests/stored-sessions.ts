import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';

import { mockPayPal, recordedBody, recordedReply } from '../src/providers/paypal/_testing';
import { PAYPAL_ORDER_ID, PAYPAL_PROVIDER_ID, eventually, fakePayPal, first, loggedFromNow } from './helpers';
import { idOnly } from './http';

const AMOUNT_EUR = 10.5;
const CURRENCY = 'eur';

export const NOW = new Date('2026-01-10T12:00:00Z');
export const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
export const daysAgo = (days: number) => hoursAgo(days * 24);

export const ORDER_PATH = `GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`;
const searchRouteOf = (start: string, end: string) =>
  `GET /v1/reporting/transactions?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=1`;
export const LAST_7_DAYS_ROUTE = searchRouteOf('2026-01-03T12:00:00Z', '2026-01-10T12:00:00Z');
export const HISTORY_SLICE_OF_HOUR_12_ROUTE = searchRouteOf('2025-09-28T00:00:00Z', '2025-10-05T12:00:00Z');

export type StoredSession = {
  createdAt: Date;
  payment?: {
    capturedAt?: Date;
    canceledAt?: Date;
    refund?: { amount: number; idempotency_key: string; createdAt: Date };
  };
  order?: { canceledAt?: Date };
};
type PayPal = ReturnType<typeof fakePayPal>;

async function storeOrder(container: MedusaContainer, collectionId: string) {
  const order = await container.resolve(Modules.ORDER).createOrders({
    currency_code: CURRENCY,
    email: 'erika@example.com',
    items: [{ title: 'Shirt', quantity: 1, unit_price: AMOUNT_EUR }],
  });
  await container.resolve(ContainerRegistrationKeys.LINK).create({
    [Modules.ORDER]: { order_id: order.id },
    [Modules.PAYMENT]: { payment_collection_id: collectionId },
  });
  return order.id;
}

async function authorize(container: MedusaContainer, paypal: PayPal, sessionId: string) {
  paypal.state.status = 'APPROVED';
  paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/authorize`] = () => {
    paypal.state.status = 'COMPLETED';
    paypal.state.payments = { authorizations: [paypal.authorization()] };
    return { status: 201, body: paypal.orderBody() };
  };
  return idOnly.parse(await container.resolve(Modules.PAYMENT).authorizePaymentSession(sessionId, {})).id;
}

async function capture(container: MedusaContainer, paypal: PayPal, paymentId: string, orderId: string | undefined) {
  paypal.routes['POST /v2/payments/authorizations/AUTH1/capture'] = paypal.captureAnswer;
  const { captures } = await container.resolve(Modules.PAYMENT).capturePayment({ payment_id: paymentId });
  paypal.state.payments = { captures: [paypal.capture()] };
  if (orderId !== undefined) {
    await container.resolve(Modules.ORDER).addOrderTransactions({
      order_id: orderId,
      amount: AMOUNT_EUR,
      currency_code: CURRENCY,
      reference: 'capture',
      reference_id: first(captures ?? []).id,
    });
  }
}

async function storePayment(
  container: MedusaContainer,
  paypal: PayPal,
  ids: { sessionId: string; orderId: string | undefined },
  { createdAt, payment }: StoredSession,
) {
  const payments = container.resolve(Modules.PAYMENT);
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const id = await authorize(container, paypal, ids.sessionId);
  const { capturedAt, canceledAt, refund } = payment ?? {};
  if (capturedAt) {
    await capture(container, paypal, id, ids.orderId);
    await pg('capture').where({ payment_id: id }).update({ created_at: capturedAt });
  }
  if (refund) {
    paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
    await payments.refundPayment({ payment_id: id, amount: refund.amount, idempotency_key: refund.idempotency_key });
    await pg('refund').where({ payment_id: id }).update({ created_at: refund.createdAt });
  }
  if (canceledAt) {
    paypal.routes['POST /v2/payments/authorizations/AUTH1/void'] = recordedReply('void-authorization', 'void');
    await payments.cancelPayment(id);
  }
  await pg('payment')
    .where({ id })
    .update({ created_at: createdAt, captured_at: capturedAt ?? null, canceled_at: canceledAt ?? null });
}

// Needs PAYPAL_AUTO_CAPTURE=false: only then does the provider leave a payment authorized
export async function storeSession(container: MedusaContainer, stored: StoredSession) {
  const paypal = fakePayPal();
  const payments = container.resolve(Modules.PAYMENT);
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const collection = await payments.createPaymentCollections({ currency_code: CURRENCY, amount: AMOUNT_EUR });
  const session = await payments.createPaymentSession(collection.id, {
    provider_id: PAYPAL_PROVIDER_ID,
    currency_code: CURRENCY,
    amount: AMOUNT_EUR,
    data: {},
  });
  const orderId = stored.order && (await storeOrder(container, collection.id));
  if (stored.payment) {
    await storePayment(container, paypal, { sessionId: session.id, orderId }, stored);
  }
  if (orderId !== undefined && stored.order?.canceledAt) {
    await container.resolve(Modules.ORDER).cancel(orderId);
    await pg('order').where({ id: orderId }).update({ canceled_at: stored.order.canceledAt });
  }
  await pg('payment_session').where({ id: session.id }).update({ created_at: stored.createdAt });
  return { paypal, sessionId: session.id };
}

export async function payPalLogsOf(container: MedusaContainer, run: () => Promise<void>) {
  const logged = loggedFromNow();
  await run();
  const endOfRun = `end of run ${NOW.getTime()}`;
  container.resolve(ContainerRegistrationKeys.LOGGER).info(endOfRun);
  await eventually(() => Promise.resolve(logged('info').includes(endOfRun) ? true : undefined));
  return ['error', 'warn', 'info'].flatMap((level) =>
    logged(level)
      .filter((message) => message.includes('[paypal]'))
      .map((message) => `${level} ${message}`),
  );
}

export const outcomesOf = (logs: string[]) =>
  logs.map((entry) => entry.match(/ALERT reconciliation (\S+)/)?.[1] ?? entry.split(' ')[0]);

export function payPalDuringRun(paypal: Pick<PayPal, 'routes'>, routes: PayPal['routes'] = {}) {
  const searchEmpty = { body: recordedBody('transaction-search', 'search empty') };
  return mockPayPal({
    [LAST_7_DAYS_ROUTE]: searchEmpty,
    [HISTORY_SLICE_OF_HOUR_12_ROUTE]: searchEmpty,
    ...paypal.routes,
    ...routes,
  });
}
