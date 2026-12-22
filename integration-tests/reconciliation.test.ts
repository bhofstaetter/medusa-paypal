import type {
  EventBusTypes,
  ICachingModuleService,
  IEventBusModuleService,
  ILockingModule,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import {
  findPayPalSessionsByPayPalIds,
  findPayPalSessionsToReconcile,
} from '../.medusa/server/src/workflows/paypal-reconciliation/lib/sessions';
import { payPalTime } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { apiOf, completionBody, idOnly, orderBody } from './http';
import { runReconciliationJob } from './reconciliation-job.mts';
import { payPalLogsOf } from './stored-sessions';

const HOUR_MS = 60 * 60 * 1000;

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('selects a captured session while recent, in its hour of the week and after its order is canceled', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      const query = container.resolve(ContainerRegistrationKeys.QUERY);
      const { data } = await query.graph({
        entity: 'payment_session',
        fields: ['created_at'],
        filters: { id: session.id },
      });
      const [row] = z.tuple([z.object({ created_at: z.date() })], z.unknown()).parse(data);
      const createdAt = row.created_at.getTime();
      const selectedAt = async (ms: number) =>
        (await findPayPalSessionsToReconcile(query, new Date(ms))).some(({ id }) => id === session.id);
      const [state] = await findPayPalSessionsByPayPalIds(query, [PAYPAL_ORDER_ID]);
      const captureIds = state?.payment?.capture_rows.map(({ id }) => id);
      expect({ count: captureIds?.length, order_capture_ids: state?.order_capture_ids }).toEqual({
        count: 1,
        order_capture_ids: captureIds,
      });

      const before = {
        recent: await selectedAt(Date.now()),
        capturedAfter48Hours: await selectedAt(createdAt + 48 * HOUR_MS),
        sameHourNextWeek: await selectedAt(createdAt + 168 * HOUR_MS),
        hourAfterThat: await selectedAt(createdAt + 169 * HOUR_MS),
      };
      const { order } = orderBody.parse(await sessionsOfCart(container, cartId));
      await container.resolve(Modules.ORDER).cancel(order.id);
      const within24HoursAfterCancel = await selectedAt(Date.now() + 23 * HOUR_MS);
      const over24HoursAfterCancel = await selectedAt(Date.now() + 25 * HOUR_MS);

      expect({ before, within24HoursAfterCancel, over24HoursAfterCancel }).toEqual({
        before: { recent: true, capturedAfter48Hours: false, sameHourNextWeek: true, hourAfterThat: false },
        within24HoursAfterCancel: true,
        over24HoursAfterCancel: false,
      });
    });

    it('finds a session by the PayPal ids Medusa stores and selects it hourly for 6 hours after a refund', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const session = await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      const payment = await paymentOfCart(container, cartId);
      const headers = await loginAsAdmin(api, container);
      expect((await api.post(`/admin/payments/${payment.id}/refund`, { amount: 30 }, { headers })).status).toBe(200);
      const query = container.resolve(ContainerRegistrationKeys.QUERY);
      const found = async (paypalIds: string[]) =>
        (await findPayPalSessionsByPayPalIds(query, paypalIds)).map(({ id, paypal_ids, payment: paid }) => ({
          id,
          paypal_ids,
          refund_ids: paid?.refund_ids,
        }));
      const refundedAmountSelectedAt = async (ms: number) =>
        (await findPayPalSessionsToReconcile(query, new Date(ms))).find(({ id }) => id === session.id)?.payment
          ?.refunded_amount;
      const sessionOf = { id: session.id, paypal_ids: [PAYPAL_ORDER_ID, 'CAP1'], refund_ids: ['REF1'] };
      const outsideEveryWindowButTheRefund = new Date(Date.now() - 40 * 24 * HOUR_MS);
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
      await pg('payment_session').where({ id: session.id }).update({ created_at: outsideEveryWindowButTheRefund });
      await pg('payment')
        .where({ id: payment.id })
        .update({ created_at: outsideEveryWindowButTheRefund, captured_at: outsideEveryWindowButTheRefund });

      expect({
        byCapture: await found(['CAP1']),
        byOrder: await found([PAYPAL_ORDER_ID]),
        unknown: await found(['CAP9']),
        inSixHours: await refundedAmountSelectedAt(Date.now() + 5 * HOUR_MS),
        afterSixHours: await refundedAmountSelectedAt(Date.now() + 7 * HOUR_MS),
      }).toEqual({
        byCapture: [sessionOf],
        byOrder: [sessionOf],
        unknown: [],
        inSixHours: 30,
        afterSixHours: undefined,
      });
    });

    async function reconcileOrderCapturedHoursAgo(
      referenceOfTheCaptureOnTheOrder: 'capture' | 'refund',
      onTestFinished: (fn: () => void) => void,
    ) {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      expect(completionBody.parse((await completeCart(api, store, cartId)).data).type).toBe('order');
      const payment = await paymentOfCart(container, cartId);
      const fiveHoursAgo = new Date(Date.now() - 5 * HOUR_MS);
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
      await pg('payment')
        .where({ id: payment.id })
        .update({ captured_at: new Date(Date.now() - 4 * HOUR_MS) });
      const captureIds = await pg('capture')
        .where({ payment_id: payment.id })
        .update({ created_at: fiveHoursAgo })
        .returning('id');
      const booked = await pg('order_transaction')
        .whereIn(
          'reference_id',
          z
            .array(idOnly)
            .parse(captureIds)
            .map(({ id }) => id),
        )
        .update({ reference: referenceOfTheCaptureOnTheOrder });
      expect(booked).toBe(1);
      paypal.state.payments = { captures: [{ ...paypal.capture(), create_time: payPalTime(fiveHoursAgo.getTime()) }] };
      const events: Pick<EventBusTypes.Event, 'name' | 'data'>[] = [];
      const eventBus = container.resolve<IEventBusModuleService>(Modules.EVENT_BUS);
      const subscriber = ({ name, data }: EventBusTypes.Event) => Promise.resolve(void events.push({ name, data }));
      const context = { subscriberId: 'test-events-of-the-run' };
      eventBus.subscribe('*', subscriber, context);
      onTestFinished(() => eventBus.unsubscribe('*', subscriber, context));
      const readsBefore = paypal.calls.length;

      const logs = await payPalLogsOf(container, () => runReconciliationJob(container));

      expect(paypal.calls.slice(readsBefore).map(({ path }) => path)).toContain(
        `/v2/checkout/orders/${PAYPAL_ORDER_ID}`,
      );
      const endOfRun = 'test.end-of-run';
      await eventBus.emit({ name: endOfRun, data: {} });
      await eventually(() => Promise.resolve(events.find(({ name }) => name === endOfRun)));
      return { logs, events: events.filter(({ name }) => name.startsWith('paypal.')) };
    }

    it('logs the alert and emits an alert event with capture id and the full amount', async ({ onTestFinished }) => {
      const { logs, events } = await reconcileOrderCapturedHoursAgo('refund', onTestFinished);

      expect(logs.some((entry) => entry.includes('ALERT reconciliation capture-without-order-transaction'))).toBe(true);
      expect(events).toMatchObject([
        {
          name: 'paypal.alert',
          data: {
            kind: 'capture-without-order-transaction',
            amount: { currency_code: 'EUR', value: '110.00' },
            ids: { capture_id: 'CAP1' },
          },
        },
      ]);
    });

    it('stays silent when the order carries the capture transaction', async ({ onTestFinished }) => {
      const { logs, events } = await reconcileOrderCapturedHoursAgo('capture', onTestFinished);

      expect({ alerts: logs.filter((entry) => entry.includes('ALERT')), events }).toEqual({ alerts: [], events: [] });
    });

    it('runs although a lock row of a dead run is left (a restart in the middle of a run), which only the Postgres locking provider keeps', async () => {
      const container = getContainer();
      await seedStore(container);
      fakePayPal();
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      // the second CI run (LOCKING_POSTGRES=true) must not fall back to another provider unnoticed
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Medusa's module keeps the id of its default provider
      const providerId = (locking as unknown as { defaultProviderId: string }).defaultProviderId;
      expect(process.env['LOCKING_POSTGRES'] === 'true' ? providerId : 'locking-postgres').toContain(
        'locking-postgres',
      );
      await locking.acquire('paypal-reconciliation', { ownerId: 'dead', expire: 1 });
      await new Promise((resolve) => setTimeout(resolve, 2500));

      await runReconciliationJob(container);

      const cache = container.resolve<ICachingModuleService>(Modules.CACHING);
      expect(await cache.get({ key: 'paypal:reconciliation:last-run' })).toMatchObject({ succeeded: true });
    });
  },
});
