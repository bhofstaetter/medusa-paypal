import { refundPaymentOfCanceledOrderWorkflow } from '@bhofstaetter/medusa-paypal/paypal-checkout';
import type { IEventBusModuleService, ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { expect, it } from 'vitest';

import { anyString, objectContaining } from '../src/providers/paypal/_testing';
import type { Call } from '../src/providers/paypal/_testing';
import { checkoutSuite } from './checkout-suite';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  first,
  loginAsAdmin,
  paymentOfCart,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { completionBody, orderBody } from './http';

const orderTransactions = z.array(
  z.object({
    transactions: z.array(z.object({ amount: z.unknown(), reference: z.unknown() }).nullable()).nullish(),
  }),
);
const anyObject: unknown = expect.any(Object);
const anyDate: unknown = expect.any(Date);

function amountSent(call: Call | undefined) {
  const sent: unknown = JSON.parse(call?.body ?? '{}');
  return z.object({ amount: z.unknown() }).parse(sent).amount;
}

checkoutSuite(({ api, getContainer, store }) => {
  it('captures on completion and refunds partially through the admin refund route', async () => {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
    const completed = await completeCart(api, store, cartId, { paypal_funding_source: 'card' });
    expect(completionBody.parse(completed.data).type).toBe('order');
    const payment = await paymentOfCart(getContainer(), cartId);
    expect([payment.captured_at, payment.data['capture_id']]).toEqual([anyDate, 'CAP1']);
    expect(payment.data['funding_source']).toBe('card');
    const paidSession = first((await sessionsOfCart(getContainer(), cartId)).payment_collection.payment_sessions);
    expect(paidSession.data).toMatchObject({ funding_source: 'card', paypal_checkout: anyObject });
    paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;

    const refunded = await api.post(
      `/admin/payments/${payment.id}/refund`,
      { amount: 30 },
      { headers: await loginAsAdmin(api, getContainer()) },
    );

    expect(refunded.status).toBe(200);
    const refundCall = paypal.calls.find((call) => call.path === '/v2/payments/captures/CAP1/refund');
    expect(amountSent(refundCall)).toEqual({ value: '30.00', currency_code: 'EUR' });
    const after = await paymentOfCart(getContainer(), cartId);
    expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([30]);
    expect(after.data['paypal_refund_ids']).toEqual(['REF1']);
  });

  // A captured PayPal payment of an order canceled without the refund of the cancel route, as when that refund failed;
  // collects the payment.refunded events until the test ends
  async function canceledOrderPayment(onTestFinished: (fn: () => void) => void) {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
    const placed = await completeCart(api, store, cartId);
    const orderId = orderBody.parse(placed.data).order.id;
    const payment = await paymentOfCart(getContainer(), cartId);
    await getContainer().resolve(Modules.ORDER).cancel(orderId);
    paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
    const refundedEvents: unknown[] = [];
    const eventBus = getContainer().resolve<IEventBusModuleService>(Modules.EVENT_BUS);
    const subscriber = (event: { data: unknown }) => Promise.resolve(void refundedEvents.push(event.data));
    const context = { subscriberId: `test-payment-refunded-${orderId}` };
    eventBus.subscribe('payment.refunded', subscriber, context);
    onTestFinished(() => eventBus.unsubscribe('payment.refunded', subscriber, context));
    const refundCalls = () => paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
    const refundTransactions = async () => {
      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({
          entity: 'order',
          fields: ['transactions.amount', 'transactions.reference'],
          filters: { id: orderId },
        });
      return orderTransactions
        .parse(data)[0]
        ?.transactions?.filter((trx) => trx?.reference === 'refund')
        .map((trx) => Number(trx?.amount));
    };
    // the event bus delivers after the workflow; a second event would come as late as the first
    const eventsSettled = async () => {
      await eventually(() => Promise.resolve(refundedEvents.length > 0 ? true : undefined));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return refundedEvents;
    };
    return { payment, orderId, refundCalls, refundTransactions, eventsSettled };
  }

  async function refuseOrderTransactionBookings(onTestFinished: (fn: () => Promise<void>) => void) {
    const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION);
    await pg.raw(
      "create function refuse_booking() returns trigger language plpgsql as $$ begin raise exception 'database gone'; end $$",
    );
    await pg.raw(
      'create trigger refuse_booking before insert on order_transaction for each statement execute function refuse_booking()',
    );
    const lift = async () => {
      await pg.raw('drop trigger if exists refuse_booking on order_transaction');
      await pg.raw('drop function if exists refuse_booking()');
    };
    onTestFinished(lift);
    return lift;
  }

  it('refunds the PayPal capture of a canceled order through the admin refund route, which Medusa refuses, once per idempotency key', async ({
    onTestFinished,
  }) => {
    const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
    const headers = await loginAsAdmin(api, getContainer());
    const body = { amount: 30, note: 'canceled', idempotency_key: 'refund-canceled-1' };

    const refunded = await api.post(`/admin/payments/${payment.id}/refund?fields=id,refunds.amount`, body, {
      headers,
    });
    const replayed = await api.post(`/admin/payments/${payment.id}/refund`, body, { headers });

    // body and query as Medusa's validators left them in req.validatedBody and req.queryConfig
    expect([refunded.status, refunded.data, replayed.status]).toEqual([
      200,
      { payment: { id: payment.id, refunds: [objectContaining({ amount: 30 })] } },
      200,
    ]);
    expect(refundCalls().map(amountSent)).toEqual([{ value: '30.00', currency_code: 'EUR' }]);
    expect(await refundTransactions()).toEqual([-30]);
    // as refundPaymentWorkflow does for an order that is not canceled: once, not for the replay
    expect(await eventsSettled()).toEqual([{ id: payment.id }]);
  });

  it('fires payment.refunded on the retry that books a refund whose first run failed after PayPal refunded', async ({
    onTestFinished,
  }) => {
    const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
    const allowBookings = await refuseOrderTransactionBookings(onTestFinished);
    const input = { payment_id: payment.id, amount: 30, idempotency_key: 'reconcile-REF1' };

    const failed = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input, throwOnError: false });
    await allowBookings();
    const retried = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input, throwOnError: false });

    expect([failed.errors.length > 0, retried.errors]).toEqual([true, []]);
    expect(refundCalls()).toHaveLength(1);
    expect(await refundTransactions()).toEqual([-30]);
    expect(await eventsSettled()).toEqual([{ id: payment.id }]);
  });

  // a replay is a run whose refund was already booked: other refunds of the payment, with or without a key, are not
  async function bookTwoRefunds(keys: (string | undefined)[], onTestFinished: (fn: () => void) => void) {
    const { payment, refundCalls, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);

    for (const idempotency_key of keys) {
      const input = { payment_id: payment.id, amount: 30, ...(idempotency_key && { idempotency_key }) };
      // oxlint-disable-next-line no-await-in-loop -- the second refund meets the booking of the first
      await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({ input });
    }

    return {
      refunds: refundCalls().length,
      booked: await refundTransactions(),
      announced: await eventsSettled(),
      payment: payment.id,
    };
  }

  // a replay is a run whose refund was already booked: other refunds of the payment, with or without a key, are not
  it('books and announces every refund of a canceled order made with different keys', async ({ onTestFinished }) => {
    const result = await bookTwoRefunds(['key-a', 'key-b'], onTestFinished);

    expect(result).toEqual({
      refunds: 2,
      booked: [-30, -30],
      announced: [{ id: result.payment }, { id: result.payment }],
      payment: anyString(),
    });
  });

  it('books and announces every refund of a canceled order made without keys', async ({ onTestFinished }) => {
    const result = await bookTwoRefunds([undefined, undefined], onTestFinished);

    expect(result).toEqual({
      refunds: 2,
      booked: [-30, -30],
      announced: [{ id: result.payment }, { id: result.payment }],
      payment: anyString(),
    });
  });

  it('fires payment.refunded on the retry of a refund although another refund of the order is booked', async ({
    onTestFinished,
  }) => {
    const { payment, refundTransactions, eventsSettled } = await canceledOrderPayment(onTestFinished);
    const run = (idempotency_key: string) =>
      refundPaymentOfCanceledOrderWorkflow(getContainer()).run({
        input: { payment_id: payment.id, amount: 30, idempotency_key },
        throwOnError: false,
      });
    await run('key-a');
    const allowBookings = await refuseOrderTransactionBookings(onTestFinished);

    const failed = await run('key-b');
    await allowBookings();
    const retried = await run('key-b');

    expect([failed.errors.length > 0, retried.errors]).toEqual([true, []]);
    expect(await refundTransactions()).toEqual([-30, -30]);
    expect(await eventsSettled()).toEqual([{ id: payment.id }, { id: payment.id }]);
  });

  // The workflow is exported: a payment whose collection belongs to no order is refunded and nothing is booked
  it('refunds and announces a payment whose collection belongs to no order', async ({ onTestFinished }) => {
    const { payment, orderId, refundCalls, refundTransactions, eventsSettled } =
      await canceledOrderPayment(onTestFinished);
    const { data } = await getContainer()
      .resolve(ContainerRegistrationKeys.QUERY)
      .graph({ entity: 'payment', fields: ['payment_collection_id'], filters: { id: payment.id } });
    await getContainer()
      .resolve(ContainerRegistrationKeys.LINK)
      .dismiss({
        [Modules.ORDER]: { order_id: orderId },
        [Modules.PAYMENT]: {
          payment_collection_id: first(z.array(z.object({ payment_collection_id: z.string() })).parse(data))
            .payment_collection_id,
        },
      });

    const { errors } = await refundPaymentOfCanceledOrderWorkflow(getContainer()).run({
      input: { payment_id: payment.id, amount: 30, idempotency_key: 'orderless-1' },
      throwOnError: false,
    });

    expect(errors).toEqual([]);
    expect(refundCalls()).toHaveLength(1);
    expect(await refundTransactions()).toEqual([]);
    expect(await eventsSettled()).toEqual([{ id: payment.id }]);
  });

  it.each([
    ['in full', 0],
    ['for the rest after a partial refund', 30],
  ])('refunds the PayPal capture %s when the admin cancels the order', async (_name, alreadyRefunded) => {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
    // the recorded refund carries the id REF1; every refund gets an id of its own, as at PayPal
    let refunds = 0;
    paypal.routes['POST /v2/payments/captures/CAP1/refund'] = (call) => {
      const answer = paypal.refundAnswer(call);
      refunds += 1;
      return { ...answer, body: { ...answer.body, id: `REF${refunds}` } };
    };
    const placed = await completeCart(api, store, cartId);
    const payment = await paymentOfCart(getContainer(), cartId);
    const { order: placedOrder } = orderBody.parse(placed.data);
    const total = Number(placedOrder['total']);
    expect(Number(payment.captured_at ? payment.data['amount'] : 0)).toBe(total);
    const headers = await loginAsAdmin(api, getContainer());
    if (alreadyRefunded > 0) {
      await api.post(`/admin/payments/${payment.id}/refund`, { amount: alreadyRefunded }, { headers });
    }

    const canceled = await api.post(`/admin/orders/${placedOrder.id}/cancel`, {}, { headers });

    expect(canceled.status).toBe(200);
    const refundCalls = paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
    const amounts = [...(alreadyRefunded > 0 ? [alreadyRefunded] : []), total - alreadyRefunded];
    expect(refundCalls.map(amountSent)).toEqual(
      amounts.map((amount) => ({ value: amount.toFixed(2), currency_code: 'EUR' })),
    );
    const after = await paymentOfCart(getContainer(), cartId);
    expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual(amounts);
    expect(after.data['paypal_refund_ids']).toEqual(amounts.map((_amount, index) => `REF${index + 1}`));
  });

  it('refunds the whole captured amount through the admin refund route and refuses a second refund', async () => {
    const paypal = fakePayPal();
    const cartId = await createCart(api, store);
    await startPayPalSession(api, store, cartId);
    paypal.state.status = 'APPROVED';
    paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
    await completeCart(api, store, cartId);
    const payment = await paymentOfCart(getContainer(), cartId);
    const total = Number(payment.data['amount']);
    paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
    const headers = await loginAsAdmin(api, getContainer());

    const refunded = await api.post(`/admin/payments/${payment.id}/refund`, { amount: total }, { headers });

    expect(refunded.status).toBe(200);
    const refundCalls = () => paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund');
    expect(refundCalls().map(amountSent)).toEqual([{ value: total.toFixed(2), currency_code: 'EUR' }]);
    const after = await paymentOfCart(getContainer(), cartId);
    expect(after.refunds.map((refund: { amount: unknown }) => Number(refund.amount))).toEqual([total]);

    const second = await api.post(
      `/admin/payments/${payment.id}/refund`,
      { amount: 1 },
      { headers, validateStatus: () => true },
    );

    expect(second.status).toBe(400);
    expect(refundCalls()).toHaveLength(1);
    // Medusa's route threw and its error handler answered: the refund lock is free again, not held until its ttl
    const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
    const key = `payment-refund:${payment.id}`;
    await eventually(
      () =>
        locking.acquire(key, { ownerId: 'next-refund', expire: 5 }).then(
          () => true,
          () => undefined,
        ),
      2000,
    );
    await locking.release(key, { ownerId: 'next-refund' });
  });
});
