import { setTimeout as sleep } from 'node:timers/promises';

import type { MedusaContainer } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { anyString, refundOf } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  startPayPalSession,
  webhookEvent,
} from './helpers';
import type { Store } from './helpers';
import { apiOf } from './http';
import { deferred } from './lock-holders';
import { apiAt, startMedusa, startPayPalStandIn } from './medusa-processes';
import type { MedusaProcess } from './medusa-processes';

// The app of this test process makes and reads the database; as a server it takes no event and no job from the workers
process.env['MEDUSA_WORKER_MODE'] = 'server';
// It creates the table of Medusa's Postgres locking provider, which one half of the tests uses
process.env['LOCKING_POSTGRES'] = 'true';

const SLOW_MS = 3000;
// Several processes with the Postgres locking provider need it (docs/setup.md#postgres-locking-with-several-processes)
const LOCK_TIMEOUT = '?options=-c%20lock_timeout%3D5s';
const ORDER = `/v2/checkout/orders/${PAYPAL_ORDER_ID}`;
const CAPTURE = `${ORDER}/capture`;
const REFUND = '/v2/payments/captures/CAP1/refund';

type PayPal = ReturnType<typeof fakePayPal>;

// PayPal does the work of the call, but its answer arrives only once the gate is open
function gateAt(paypal: PayPal, route: string) {
  const answerRoute = paypal.routes[route];
  const opened = deferred();
  let calls = 0;
  paypal.routes[route] = async (call) => {
    calls += 1;
    const reply = typeof answerRoute === 'function' ? await answerRoute(call) : (answerRoute ?? {});
    await opened.promise;
    return reply;
  };
  return {
    calls: () => calls,
    reached: () => eventually(() => Promise.resolve(calls > 0 || undefined)),
    open: opened.resolve,
  };
}

type Race = {
  gate: ReturnType<typeof gateAt>;
  second: () => Promise<unknown>;
  lock: string;
  requestedBy: MedusaProcess[];
};

const refundLockOf = (paymentId: string) => ({ lock: `payment-refund:${paymentId}` });

// The gate of the first one opens once the second one has asked for the lock; a second one that never asks for it fails
// the test here, because Medusa's own lock of the order can hide in the result that the lock of the plugin is missing
async function secondStartsWhileFirstWaitsForPayPal({ gate, second, lock, requestedBy }: Race) {
  await gate.reached();
  const requests = () => requestedBy.reduce((sum, medusa) => sum + medusa.requestsOfLock(lock), 0);
  const before = requests();
  const running = second();
  try {
    await eventually(() => Promise.resolve(requests() > before || undefined));
  } finally {
    gate.open();
    await running;
  }
}

const callsTo = (paypal: PayPal, path: string) => paypal.calls.filter((call) => call.path === path).length;

function refundMadeInPayPal(paypal: PayPal, id: string, value: string, status = 'COMPLETED') {
  const { custom_id: _medusaMarker, ...recorded } = refundOf(status);
  const refund = { ...recorded, id, amount: { currency_code: 'EUR', value } };
  paypal.routes[`GET /v2/payments/refunds/${id}`] = { body: refund };
  return refund;
}

async function feedOf(container: MedusaContainer) {
  const entries = await container.resolve(Modules.NOTIFICATION).listNotifications({ channel: 'feed' });
  return entries.map(({ data }) => data?.['title']);
}

async function cancelOrders(container: MedusaContainer) {
  const orders = container.resolve(Modules.ORDER);
  const placed = await orders.listOrders({}, { select: ['id'] });
  await orders.cancel(placed.map(({ id }) => id));
}

const openJobs = z
  .object({ active: z.number(), waiting: z.number(), delayed: z.number(), prioritized: z.number() })
  .transform((counts) => Object.values(counts).reduce((sum, count) => sum + count, 0));

async function everyEventHandled(container: MedusaContainer) {
  const queue: unknown = Reflect.get(container.resolve(Modules.EVENT_BUS), 'queue_');
  const { getJobCounts } = z.object({ getJobCounts: z.function() }).parse(queue);
  await eventually(async () => openJobs.parse(await Reflect.apply(getJobCounts, queue, [])) === 0 || undefined);
}

async function slowReadOf(medusa: MedusaProcess) {
  const inTime = await Promise.race([medusa.run('read').then(() => true), sleep(SLOW_MS, false)]);
  return inTime ? [] : [medusa.name];
}

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer, dbConfig }) => {
    const api = apiOf(runnerApi);
    let store: Store;
    let headers: Record<string, string>;
    let standIn: Awaited<ReturnType<typeof startPayPalStandIn>>;

    beforeAll(async () => {
      store = await seedStore(getContainer());
      headers = await loginAsAdmin(api, getContainer());
      standIn = await startPayPalStandIn();
    });
    afterAll(() => standIn.stop());

    describe.runIf(process.env['REDIS_URL']).each([
      ['Redis', { LOCKING_POSTGRES: 'false' }, ''],
      ['Postgres', { LOCKING_POSTGRES: 'true' }, LOCK_TIMEOUT],
    ])('two servers and two workers with the %s locking provider', (_provider, locking, urlOptions) => {
      const servers: MedusaProcess[] = [];
      const workers: MedusaProcess[] = [];
      const processes = () => [...servers, ...workers];
      const apiOfServer = (index: number) => apiAt(servers[index]?.origin ?? '', api);

      beforeAll(async () => {
        const env = { DATABASE_URL: dbConfig.clientUrl + urlOptions, PAYPAL_STAND_IN: standIn.url, ...locking };
        const start = async (mode: 'server' | 'worker', started: MedusaProcess[]) => {
          started.push(await startMedusa(mode, env));
        };
        const starts = [
          start('server', servers),
          start('server', servers),
          start('worker', workers),
          start('worker', workers),
        ];
        await Promise.allSettled(starts);
        await Promise.all(starts);
      });
      afterAll(() => Promise.all(processes().map(({ stop }) => stop())));

      async function approvedCart() {
        const paypal = fakePayPal();
        const cartId = await createCart(apiOfServer(0), store);
        await startPayPalSession(apiOfServer(0), store, cartId);
        paypal.state.status = 'APPROVED';
        paypal.routes[`POST ${CAPTURE}`] = paypal.captureWith('COMPLETED');
        return { paypal, cartId };
      }

      async function paidCart() {
        const { paypal, cartId } = await approvedCart();
        await completeCart(apiOfServer(0), store, cartId);
        paypal.routes[`POST ${REFUND}`] = paypal.refundAnswerWithOwnId;
        await everyEventHandled(getContainer());
        return { paypal, cartId, paymentId: (await paymentOfCart(getContainer(), cartId)).id };
      }

      const orderIdOf = z.object({ data: z.object({ order: z.object({ id: z.string() }).optional() }) });
      const complete = async (server: number, cartId: string) =>
        orderIdOf.parse(await completeCart(apiOfServer(server), store, cartId)).data.order?.id;
      const refund = async (server: number, paymentId: string, body: object) => {
        const config = { headers, validateStatus: () => true };
        return (await apiOfServer(server).post(`/admin/payments/${paymentId}/refund`, body, config)).status;
      };
      const sendWebhook = (event: object) =>
        apiOfServer(1).post('/hooks/payment/pp_paypal_paypal', event, { headers: SIGNED_HEADERS });

      async function outcomeOf(paypal: PayPal, cartId: string) {
        await everyEventHandled(getContainer());
        const payment = await paymentOfCart(getContainer(), cartId);
        const orders = await getContainer()
          .resolve(Modules.ORDER)
          .listOrders({}, { select: ['id'] });
        return {
          orders: orders.map(({ id }) => id),
          captures: callsTo(paypal, CAPTURE),
          captured: payment.captured_at !== null,
          refunds: payment.refunds.map(({ amount }) => amount).toSorted((a, b) => b - a),
          refundIds: payment.data['paypal_refund_ids'],
          alerts: await feedOf(getContainer()),
          slow: (await Promise.all(processes().map(slowReadOf))).flat(),
        };
      }
      const paidOnce = {
        orders: [anyString()],
        captures: 1,
        captured: true,
        refunds: [],
        refundIds: undefined,
        alerts: [],
        slow: [],
      };

      it('captures once and places one order when both servers complete the cart', async () => {
        const { paypal, cartId } = await approvedCart();
        const gate = gateAt(paypal, `POST ${CAPTURE}`);
        const answers: (string | undefined)[] = [];
        const completeAt = async (server: number) => void answers.push(await complete(server, cartId));

        const first = completeAt(0);
        const second = () => completeAt(1);
        await secondStartsWhileFirstWaitsForPayPal({ gate, second, lock: cartId, requestedBy: servers });
        await first;

        const outcome = await outcomeOf(paypal, cartId);
        expect({ answers, ...outcome }).toEqual({ answers: [...outcome.orders, ...outcome.orders], ...paidOnce });
      });

      it('captures once when the capture webhook reaches a worker while a server completes the cart', async () => {
        const { paypal, cartId } = await approvedCart();
        const gate = gateAt(paypal, `POST ${CAPTURE}`);

        const first = complete(0, cartId);
        const second = async () => {
          await sendWebhook(paypal.captureEvent('WH-CAPTURED'));
          await everyEventHandled(getContainer());
        };
        await secondStartsWhileFirstWaitsForPayPal({ gate, second, lock: cartId, requestedBy: workers });

        const answers = [await first];
        const outcome = await outcomeOf(paypal, cartId);
        expect({ answers, ...outcome }).toEqual({ answers: outcome.orders, ...paidOnce });
      });

      it('captures once when a server completes the cart while a worker captures for the approval webhook', async () => {
        const { paypal, cartId } = await approvedCart();
        const gate = gateAt(paypal, `POST ${CAPTURE}`);
        const answers: (string | undefined)[] = [];

        await sendWebhook(webhookEvent('WH-APPROVED', 'CHECKOUT.ORDER.APPROVED', paypal.orderBody()));
        const second = async () => void answers.push(await complete(0, cartId));
        await secondStartsWhileFirstWaitsForPayPal({ gate, second, lock: cartId, requestedBy: servers });

        const outcome = await outcomeOf(paypal, cartId);
        expect({ answers, ...outcome }).toEqual({ answers: outcome.orders, ...paidOnce });
      });

      it('refunds once when both servers get the same refund', async () => {
        const { paypal, cartId, paymentId } = await paidCart();
        const gate = gateAt(paypal, `POST ${REFUND}`);
        const body = { amount: 30, idempotency_key: 'same-refund' };
        const answers: number[] = [];

        const first = refund(0, paymentId, body);
        const second = async () => void answers.push(await refund(1, paymentId, body));
        await secondStartsWhileFirstWaitsForPayPal({
          gate,
          second,
          ...refundLockOf(paymentId),
          requestedBy: servers,
        });

        answers.push(await first);
        expect({ answers, sent: callsTo(paypal, REFUND), ...(await outcomeOf(paypal, cartId)) }).toEqual({
          ...paidOnce,
          answers: [200, 200],
          sent: 1,
          refunds: [30],
          refundIds: ['REF1'],
        });
      });

      // Medusa's refund workflow locks the order; the plugin's one for a canceled order does not, so there only the lock
      // of the plugin is left
      it.each([
        ['an order', () => Promise.resolve()],
        ['a canceled order', () => cancelOrders(getContainer())],
      ])('keeps both refund ids of PayPal when both servers refund a part of %s', async (_order, prepareOrder) => {
        const { paypal, cartId, paymentId } = await paidCart();
        await prepareOrder();
        const gate = gateAt(paypal, `POST ${REFUND}`);
        const answers: number[] = [];

        const first = refund(0, paymentId, { amount: 30 });
        const second = async () => void answers.push(await refund(1, paymentId, { amount: 20 }));
        await secondStartsWhileFirstWaitsForPayPal({
          gate,
          second,
          ...refundLockOf(paymentId),
          requestedBy: servers,
        });

        answers.push(await first);
        expect({ answers, sent: callsTo(paypal, REFUND), ...(await outcomeOf(paypal, cartId)) }).toEqual({
          ...paidOnce,
          answers: [200, 200],
          sent: 2,
          refunds: [30, 20],
          refundIds: ['REF1', 'REF2'],
        });
      });

      it('keeps both refund ids and raises no alert when the hourly run records a refund made in PayPal while a server refunds', async () => {
        const { paypal, cartId, paymentId } = await paidCart();
        const madeInPayPal = refundMadeInPayPal(paypal, 'R1', '2.00');
        paypal.routes[`POST ${REFUND}`] = (call) => {
          const reply = paypal.refundAnswerWithOwnId(call);
          const captures = [paypal.capture('PARTIALLY_REFUNDED')];
          paypal.state.payments = { captures, refunds: [madeInPayPal, reply.body] };
          return reply;
        };
        const gate = gateAt(paypal, `POST ${REFUND}`);

        const first = refund(0, paymentId, { amount: 30 });
        const second = () => workers[0]?.run('reconcile') ?? Promise.resolve();
        await secondStartsWhileFirstWaitsForPayPal({
          gate,
          second,
          ...refundLockOf(paymentId),
          requestedBy: workers,
        });

        expect({ status: await first, sent: callsTo(paypal, REFUND), ...(await outcomeOf(paypal, cartId)) }).toEqual({
          ...paidOnce,
          status: 200,
          sent: 1,
          refunds: [30, 2],
          refundIds: ['REF1', 'R1'],
        });
      });

      it('records a refund and raises its alert once when both workers start the hourly run, and the refused worker still reads', async () => {
        const { paypal, cartId } = await paidCart();
        const recorded = refundMadeInPayPal(paypal, 'R1', '2.00');
        const refunds = [recorded, refundMadeInPayPal(paypal, 'R2', '1.00', 'PENDING')];
        paypal.state.payments = { captures: [paypal.capture('PARTIALLY_REFUNDED')], refunds };
        const gate = gateAt(paypal, `GET ${ORDER}`);
        const [one, other] = workers;

        const first = one?.run('reconcile');
        await gate.reached();
        const second = other?.run('reconcile');
        await Promise.race([second, eventually(() => Promise.resolve(gate.calls() > 1 || undefined))]);
        const duringFirstRun = { runsAtPayPal: gate.calls(), slow: other && (await slowReadOf(other)) };
        gate.open();
        await Promise.all([first, second]);

        expect({ duringFirstRun, ...(await outcomeOf(paypal, cartId)) }).toEqual({
          ...paidOnce,
          duringFirstRun: { runsAtPayPal: 1, slow: [] },
          refunds: [2],
          refundIds: ['R1'],
          alerts: [anyString()],
        });
      });
    });
  },
});
