import { asValue } from '@medusajs/framework/awilix';
import type { MedusaContainer, RemoteQueryFunction } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { reconcilePayPalPayments } from '../.medusa/server/src/workflows/paypal-reconciliation/lib/reconcile';
import {
  payPalRefund,
  payPalTime,
  recordedSearchPage,
  refundOf,
  transactionOf,
} from '../src/providers/paypal/_testing';
import { fakePayPal } from './helpers';
import {
  HISTORY_SLICE_OF_HOUR_12_ROUTE,
  LAST_7_DAYS_ROUTE,
  NOW,
  ORDER_PATH,
  daysAgo,
  hoursAgo,
  outcomesOf,
  payPalDuringRun,
  payPalLogsOf,
  storeSession,
} from './stored-sessions';
import type { StoredSession } from './stored-sessions';

// Read by examples/backend/medusa-config.ts when the runner loads it: an authorized payment stays uncaptured
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

const ANY_FIELDS: unknown = expect.any(Array);
const hour = (startHoursAgo: number) => ({ $gte: hoursAgo(startHoursAgo), $lt: hoursAgo(startHoursAgo - 1) });
const money = (value: string) => ({ currency_code: 'EUR', value });

const unpaid = (days: number): StoredSession => ({ createdAt: daysAgo(days) });
const authorized = (days: number): StoredSession => ({ createdAt: daysAgo(days), payment: {} });
const captured = (days: number) => ({ createdAt: daysAgo(days), payment: { capturedAt: daysAgo(days) } });
const canceledAgo = (days: number, canceledDays: number): StoredSession => ({
  createdAt: daysAgo(days),
  payment: { canceledAt: daysAgo(canceledDays) },
});
const orderCanceledSince = (hours: number) => ({ order: { canceledAt: hoursAgo(hours) } });
const withOrder = { order: {} };
const OUTSIDE_HOURLY_WINDOWS_DAYS = 100 + 5 / 24;

const transactionRow = (code: string, status: string, info: Record<string, unknown>) => ({
  transaction_info: {
    ...transactionOf(code, status),
    transaction_id: 'TX1',
    transaction_initiation_date: hoursAgo(3).toISOString(),
    transaction_updated_date: hoursAgo(3).toISOString(),
    transaction_amount: money('10.00'),
    ...info,
  },
});

medusaIntegrationTestRunner({
  testSuite: ({ getContainer }) => {
    const reconcile = (container: MedusaContainer = getContainer()) =>
      payPalLogsOf(getContainer(), () => reconcilePayPalPayments(container, {}, NOW));

    it('queries recent sessions, open authorizations, payments captured, canceled or refunded in Medusa, canceled orders and this hour of the weekly check', async () => {
      payPalDuringRun(fakePayPal());
      const query = getContainer().resolve(ContainerRegistrationKeys.QUERY);
      const queries: unknown[] = [];
      const container = getContainer().createScope();
      const recordingQuery: Pick<RemoteQueryFunction, 'graph'> = {
        graph: (config, options) => {
          queries.push(structuredClone(config));
          return query.graph(config, options);
        },
      };
      container.register(ContainerRegistrationKeys.QUERY, asValue(recordingQuery));

      const logs = await reconcile(container);

      const weeks = Array.from({ length: 26 }, (_, week) => ({ created_at: hour(week * 168) }));
      expect(queries).toEqual([
        {
          entity: 'payment_session',
          fields: ANY_FIELDS,
          filters: { provider_id: 'pp_paypal_paypal', created_at: { $gte: new Date('2026-01-10T06:00:00Z') } },
        },
        {
          entity: 'payment_session',
          fields: ANY_FIELDS,
          filters: {
            provider_id: 'pp_paypal_paypal',
            status: 'authorized',
            created_at: { $gte: new Date('2025-12-11T12:00:00Z') },
            payment: { captured_at: null, canceled_at: null },
          },
        },
        {
          entity: 'payment_session',
          fields: ANY_FIELDS,
          filters: {
            provider_id: 'pp_paypal_paypal',
            $or: [
              { payment: { captured_at: { $gte: new Date('2026-01-10T06:00:00Z') } } },
              { payment: { canceled_at: { $gte: new Date('2026-01-10T06:00:00Z') } } },
              { payment: { refunds: { created_at: { $gte: new Date('2026-01-10T06:00:00Z') } } } },
            ],
          },
        },
        {
          entity: 'order',
          fields: ['payment_collections.payment_sessions.id'],
          filters: { canceled_at: { $gte: new Date('2026-01-09T12:00:00Z') } },
        },
        {
          entity: 'payment_session',
          fields: ANY_FIELDS,
          filters: { provider_id: 'pp_paypal_paypal', $or: weeks },
        },
      ]);
      expect(weeks.at(-1)).toEqual({
        created_at: { $gte: new Date('2025-07-19T12:00:00Z'), $lt: new Date('2025-07-19T13:00:00Z') },
      });
      expect(logs).toEqual([]);
    });

    it('alerts a canceled order without refund whose session was paid 40 days ago', async () => {
      const { paypal } = await storeSession(getContainer(), { ...captured(40), ...orderCanceledSince(2) });
      paypal.state.payments = { captures: [{ ...paypal.capture(), create_time: payPalTime(daysAgo(40).getTime()) }] };
      payPalDuringRun(paypal);

      expect(outcomesOf(await reconcile())).toEqual(['canceled-order-not-refunded']);
    });

    it('reads the PayPal order of a session both lookups find only once', async () => {
      const { paypal } = await storeSession(getContainer(), { createdAt: hoursAgo(5), payment: {}, ...withOrder });
      paypal.state.payments = {};
      const calls = payPalDuringRun(paypal);

      await reconcile();

      expect(calls.filter(({ path }) => path.includes('/v2/checkout/orders/'))).toHaveLength(1);
    });

    it.for<[string, StoredSession, boolean]>([
      ['no payment, created exactly 6 hours ago', unpaid(0.25), true],
      ['no payment, created a minute more than 6 hours ago', unpaid(0.25 + 1 / 1440), false],
      ['an authorized payment of 20 days', authorized(20), true],
      ['an authorized payment of exactly 30 days', authorized(30), true],
      ['an authorized payment of more than 30 days', authorized(30.01), false],
      ['a captured payment of 20 days', captured(20), false],
      ['a canceled payment of 20 days', canceledAgo(20, 19), false],
      ['an order of 40 days canceled 23 hours ago', { ...captured(40), ...orderCanceledSince(23) }, true],
      ['an order of 40 days canceled exactly 24 hours ago', { ...captured(40), ...orderCanceledSince(24) }, true],
      ['an order of 40 days canceled more than 24 hours ago', { ...captured(40), ...orderCanceledSince(24.1) }, false],
      ['a captured payment of 2 weeks', captured(14), true],
      ['a captured payment of 2 weeks and 1 hour', captured(14 + 1 / 24), false],
      ['a captured payment of 25 weeks', captured(175), true],
      ['a captured payment of 26 weeks', captured(182), false],
      ['no payment and no order, 1 week', unpaid(7), true],
      ['no payment and no order, 2 weeks', unpaid(14), false],
      ['an order without payment, 4 weeks', { ...unpaid(28), ...withOrder }, true],
      ['an order without payment, 5 weeks', { ...unpaid(35), ...withOrder }, false],
      ['a payment of 5 weeks canceled 29 days ago', canceledAgo(35, 29), true],
      ['a payment of 5 weeks canceled exactly 30 days ago', canceledAgo(35, 30), true],
      ['a payment of 5 weeks canceled 31 days ago', canceledAgo(35, 31), false],
    ])('reads the PayPal order of a session with %s', async ([_name, stored, read]) => {
      const { paypal } = await storeSession(getContainer(), stored);
      paypal.state.status = 'COMPLETED';
      paypal.state.payments = {};
      const calls = payPalDuringRun(paypal);

      await reconcile();

      expect(calls.some(({ path }) => path.includes('/v2/checkout/orders/'))).toBe(read);
    });

    async function reconcileListed(
      stored: Pick<StoredSession, 'payment'>,
      rowOf: (sessionId: string) => ReturnType<typeof transactionRow>,
      paymentsOf: (paypal: ReturnType<typeof fakePayPal>) => object,
      routes: Parameters<typeof payPalDuringRun>[1] = {},
    ) {
      const { paypal, sessionId } = await storeSession(getContainer(), {
        createdAt: daysAgo(OUTSIDE_HOURLY_WINDOWS_DAYS),
        ...stored,
        ...withOrder,
      });
      paypal.state.payments = paymentsOf(paypal);
      const calls = payPalDuringRun(paypal, {
        [LAST_7_DAYS_ROUTE]: { body: recordedSearchPage([rowOf(sessionId)]) },
        ...routes,
      });
      const logs = await reconcile();
      const refunds = await getContainer().resolve(Modules.PAYMENT).listRefunds();
      return {
        logs,
        paths: calls.map(({ method, path }) => `${method} ${path}`),
        refunds: refunds.map(({ amount, idempotency_key }) => ({ amount, idempotency_key })),
      };
    }

    const capturedAt = daysAgo(OUTSIDE_HOURLY_WINDOWS_DAYS);

    it('reads the PayPal order for a refund made in PayPal: recorded in Medusa', async () => {
      const refund = payPalRefund({ id: 'REF1', amount: money('2.00') });
      const { logs, paths, refunds } = await reconcileListed(
        { payment: { capturedAt } },
        (custom_field) => transactionRow('T1107', 'S', { transaction_id: 'REF1', custom_field }),
        (paypal) => ({
          captures: [{ ...paypal.capture('PARTIALLY_REFUNDED'), create_time: payPalTime(hoursAgo(3).getTime()) }],
          refunds: [refund],
        }),
        { 'GET /v2/payments/refunds/REF1': { body: refund } },
      );

      expect({ outcomes: outcomesOf(logs), read: paths.includes(ORDER_PATH), refunds }).toEqual({
        outcomes: ['info'],
        read: true,
        refunds: [{ amount: 2, idempotency_key: 'paypal-refund:REF1:2.00' }],
      });
    });

    it('finds the session of a Medusa refund that failed at PayPal through its capture: refund-missing-at-paypal', async () => {
      const refund = { amount: 5, idempotency_key: 'ref_1', createdAt: capturedAt };
      const { logs, paths } = await reconcileListed(
        { payment: { capturedAt, refund } },
        () =>
          transactionRow('T1107', 'D', {
            transaction_id: 'REF1',
            custom_field: 'medusa-refund.ref_1',
            paypal_reference_id: 'CAP1',
          }),
        (paypal) => ({
          captures: [{ ...paypal.capture(), create_time: payPalTime(hoursAgo(3).getTime()) }],
          refunds: [{ ...refundOf('FAILED'), id: 'REF1', amount: money('5.00') }],
        }),
      );

      expect({ outcomes: outcomesOf(logs), paths }).toEqual({
        outcomes: ['refund-missing-at-paypal'],
        paths: [LAST_7_DAYS_ROUTE, HISTORY_SLICE_OF_HOUR_12_ROUTE, ORDER_PATH, ORDER_PATH],
      });
    });

    it('leaves a row whose reference no session has to the other windows', async () => {
      const { logs, paths } = await reconcileListed(
        { payment: { capturedAt } },
        () => transactionRow('T1107', 'D', { custom_field: 'medusa-refund.ref_1', paypal_reference_id: 'CAP9' }),
        (paypal) => ({ captures: [paypal.capture()] }),
      );

      expect({ logs, paths }).toEqual({ logs: [], paths: [LAST_7_DAYS_ROUTE, HISTORY_SLICE_OF_HOUR_12_ROUTE] });
    });
  },
});
