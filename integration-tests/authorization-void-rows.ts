import { randomUUID } from 'node:crypto';

import type {
  IEventBusModuleService,
  IOrderModuleService,
  IPaymentModuleService,
  Logger,
  MedusaContainer,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { expect } from 'vitest';

import { authorizationAged, recordedReply } from '../src/providers/paypal/_testing';
import { PAYPAL_PROVIDER_ID, eventually, fakePayPal, first, loggedFromNow } from './helpers';
import { runReconciliationJob } from './reconciliation-job.mts';

type PayPal = ReturnType<typeof fakePayPal>;

const VOID_PATH = '/v2/payments/authorizations/AUTH1/void';
const HOUR_MS = 60 * 60 * 1000;
const AMOUNT_EUR = 110;
export const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

export const voidRequestsOf = ({ calls }: PayPal) =>
  calls.filter(({ path }) => path.endsWith('/void')).map(({ method, path }) => `${method} ${path}`);
export const ANY_DATE: unknown = expect.any(Date);
export const ONE_VOID = [`POST ${VOID_PATH}`];

export function authorizeAtPayPal(paypal: PayPal, ageHours: number, onVoid: () => Promise<void> = async () => {}) {
  paypal.state.status = 'COMPLETED';
  paypal.state.payments = {
    authorizations: [
      { ...paypal.authorization(), ...authorizationAged('AUTH1', ageHours / 24), amount: paypal.amount() },
    ],
  };
  paypal.routes[`POST ${VOID_PATH}`] = async () => {
    await onVoid();
    return recordedReply('void-authorization', 'void');
  };
}

export async function cartlessSession(container: MedusaContainer, metadata: Record<string, unknown> = {}) {
  const payments = container.resolve<IPaymentModuleService>(Modules.PAYMENT);
  const collection = await payments.createPaymentCollections({ currency_code: 'eur', amount: AMOUNT_EUR, metadata });
  const session = await payments.createPaymentSession(collection.id, {
    provider_id: PAYPAL_PROVIDER_ID,
    currency_code: 'eur',
    amount: AMOUNT_EUR,
    data: {},
  });
  return { collectionId: collection.id, sessionId: session.id };
}

export async function authorizedPayment(container: MedusaContainer, metadata: Record<string, unknown> = {}) {
  const paypal = fakePayPal();
  const { collectionId, sessionId } = await cartlessSession(container, metadata);
  authorizeAtPayPal(paypal, 5);
  const payment = await container
    .resolve<IPaymentModuleService>(Modules.PAYMENT)
    .authorizePaymentSession(sessionId, {});
  return { paypal, collectionId, sessionId, paymentId: first(payment ? [payment] : []).id };
}

export async function linkOrder(container: MedusaContainer, collectionId: string) {
  const order = await container
    .resolve<IOrderModuleService>(Modules.ORDER)
    .createOrders({ currency_code: 'eur', items: [{ title: 'Shirt', quantity: 1, unit_price: AMOUNT_EUR }] });
  await container.resolve(ContainerRegistrationKeys.LINK).create({
    [Modules.ORDER]: { order_id: order.id },
    [Modules.PAYMENT]: { payment_collection_id: collectionId },
  });
  return order.id;
}

async function cancelOrderKeepingPayment(container: MedusaContainer, orderId: string) {
  await container
    .resolve(ContainerRegistrationKeys.PG_CONNECTION)('order')
    .where({ id: orderId })
    .update({ status: 'canceled', canceled_at: hoursAgo(2) });
}

export async function paymentOfCanceledOrder(container: MedusaContainer, metadata: Record<string, unknown> = {}) {
  const authorized = await authorizedPayment(container, metadata);
  const orderId = await linkOrder(container, authorized.collectionId);
  await cancelOrderKeepingPayment(container, orderId);
  return { ...authorized, orderId };
}

export const storedPayments = (container: MedusaContainer, id: string) =>
  container.resolve<IPaymentModuleService>(Modules.PAYMENT).listPayments({ id }, { relations: ['captures'] });

const alertData = z.object({ kind: z.string() });
const LEVELS = ['info', 'warn', 'error'];
// The hourly run checks the webhook subscription only in UTC hour 0, which the fake PayPal does not answer
const isOfReconciliation = (message: string) =>
  message.startsWith('[paypal]') && !message.startsWith('[paypal] webhook check failed');

// Waits for a marker behind the last alert and the last log line, so an empty result is not just an early one
export async function reportsDuring(container: MedusaContainer, act: () => Promise<unknown>) {
  const marker = `reports-delivered-${randomUUID()}`;
  const eventBus = container.resolve<IEventBusModuleService>(Modules.EVENT_BUS);
  const kinds: string[] = [];
  let delivered = false;
  const collectAlert = ({ data }: { data: unknown }) => Promise.resolve(void kinds.push(alertData.parse(data).kind));
  eventBus.subscribe('paypal.alert', collectAlert, { subscriberId: marker });
  eventBus.subscribe(marker, () => Promise.resolve(void (delivered = true)), { subscriberId: marker });
  const logged = loggedFromNow();

  await act();

  container.resolve<Logger>(ContainerRegistrationKeys.LOGGER).info(marker);
  await eventBus.emit({ name: marker, data: {} });
  await eventually(() => Promise.resolve((delivered && logged('info').includes(marker)) || undefined));
  eventBus.unsubscribe('paypal.alert', collectAlert, { subscriberId: marker });
  const logs = LEVELS.flatMap((level) =>
    logged(level)
      .filter(isOfReconciliation)
      .map((message) => `${level} ${message}`),
  );
  return { kinds, logs };
}

export const reconcile = (container: MedusaContainer) =>
  reportsDuring(container, () => runReconciliationJob(container));
