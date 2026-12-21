import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configRegistrationOf } from '../../paypal-checkout/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  capture,
  lockingOf,
  outcomesOf,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
  canceledOrderSince,
  withCanceledOrder,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { reconcilePayPalSessionsOf } from '../lib/reconcile';

const DAYS_AGO = (days: number) => HOURS_AGO(days * 24).toISOString();

const captured = (days: number) => paymentRow({ created_at: DAYS_AGO(days), captured_at: DAYS_AGO(days) });
const authorized = (days: number) => paymentRow({ created_at: DAYS_AGO(days) });
const canceledAgo = (days: number, canceledDays: number) =>
  paymentRow({ created_at: DAYS_AGO(days), canceled_at: DAYS_AGO(canceledDays) });
const hour = (hoursAgo: number) => ({ $gte: HOURS_AGO(hoursAgo), $lt: HOURS_AGO(hoursAgo - 1) });

const ORPHAN_AUTH = paypalOrder({ authorizations: [authorization('CREATED')] });

describe('reconcilePayPalPayments', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('queries recent sessions, open authorizations, payments captured, canceled or refunded in Medusa, canceled orders and this hour of the weekly check', async () => {
    const { container, queries, fetchStub } = setup([], {});
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    const weeks = Array.from({ length: 26 }, (_, week) => ({ created_at: hour(week * 168) }));
    expect(queries).toEqual([
      {
        entity: 'payment_session',
        fields: expect.any(Array),
        filters: { provider_id: 'pp_paypal_paypal', created_at: { $gte: new Date('2026-01-10T06:00:00Z') } },
      },
      {
        entity: 'payment_session',
        fields: expect.any(Array),
        filters: {
          provider_id: 'pp_paypal_paypal',
          status: 'authorized',
          created_at: { $gte: new Date('2025-12-11T12:00:00Z') },
          payment: { captured_at: null, canceled_at: null },
        },
      },
      {
        entity: 'payment_session',
        fields: expect.any(Array),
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
        fields: expect.any(Array),
        filters: { provider_id: 'pp_paypal_paypal', $or: weeks },
      },
    ]);
    expect(weeks.at(-1)).toEqual({
      created_at: { $gte: new Date('2025-07-19T12:00:00Z'), $lt: new Date('2025-07-19T13:00:00Z') },
    });
  });

  it('alerts a canceled order without refund whose session was paid 40 days ago', async () => {
    const payment = paymentRow({ created_at: DAYS_AGO(40), captured_at: DAYS_AGO(40) });
    const row = sessionRow({ created_at: DAYS_AGO(40), status: 'authorized', payment, ...withCanceledOrder });
    const { container, logs, fetchStub } = setup([row], {
      ORDER1: paypalOrder({ captures: [capture('COMPLETED', '10.50', 40 * 24)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(outcomesOf(logs)).toEqual(['canceled-order-not-refunded']);
  });

  it('finds a refund in Medusa of an old payment that never reached PayPal within the hour', async () => {
    const refunds = [{ amount: 2, idempotency_key: 'ref_1', created_at: HOURS_AGO(2).toISOString() }];
    const payment = paymentRow({ created_at: DAYS_AGO(40), captured_at: DAYS_AGO(40), refunds });
    const row = sessionRow({ created_at: DAYS_AGO(40), status: 'authorized', payment, ...withOrder });
    const { container, logs, fetchStub } = setup([row], {
      ORDER1: paypalOrder({ captures: [capture('COMPLETED', '10.50', 40 * 24)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(outcomesOf(logs)).toEqual(['refund-missing-at-paypal']);
  });

  it('reads the PayPal order of a session both lookups find only once', async () => {
    const row = sessionRow({ status: 'authorized', payment: paymentRow(), ...withOrder });
    const { container, requests, fetchStub } = setup([row], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(requests.filter(({ url }) => url.includes('/v2/checkout/orders/'))).toHaveLength(1);
  });

  // Whole weeks ago means: created in this hour of the week, so the weekly check reads it in this run
  it.for<[string, number, ReturnType<typeof paymentRow> | null, Parameters<typeof sessionRow>[0], boolean]>([
    ['no payment, created exactly 6 hours ago', 0.25, null, {}, true],
    ['no payment, created a minute more than 6 hours ago', 0.25 + 1 / 1440, null, {}, false],
    ['an authorized payment of 20 days', 20, authorized(20), {}, true],
    ['an authorized payment of exactly 30 days', 30, authorized(30), {}, true],
    ['an authorized payment of more than 30 days', 30.01, authorized(30.01), {}, false],
    ['a captured payment of 20 days', 20, captured(20), {}, false],
    ['a canceled payment of 20 days', 20, canceledAgo(20, 19), {}, false],
    ['an order of 40 days canceled 23 hours ago', 40, captured(40), canceledOrderSince(23), true],
    ['an order of 40 days canceled exactly 24 hours ago', 40, captured(40), canceledOrderSince(24), true],
    ['an order of 40 days canceled more than 24 hours ago', 40, captured(40), canceledOrderSince(24.1), false],
    ['a captured payment of 2 weeks', 14, captured(14), {}, true],
    ['a captured payment of 2 weeks and 1 hour', 14 + 1 / 24, captured(14 + 1 / 24), {}, false],
    ['a captured payment of 25 weeks', 175, captured(175), {}, true],
    ['a captured payment of 26 weeks', 182, captured(182), {}, false],
    ['no payment and no order, 1 week', 7, null, {}, true],
    ['no payment and no order, 2 weeks', 14, null, {}, false],
    ['an order without payment, 4 weeks', 28, null, withOrder, true],
    ['an order without payment, 5 weeks', 35, null, withOrder, false],
    ['a payment of 5 weeks canceled 29 days ago', 35, canceledAgo(35, 29), {}, true],
    ['a payment of 5 weeks canceled exactly 30 days ago', 35, canceledAgo(35, 30), {}, true],
    ['a payment of 5 weeks canceled 31 days ago', 35, canceledAgo(35, 31), {}, false],
  ])('reads the PayPal order of a session with %s', async ([_name, days, payment, order, read]) => {
    const status = payment ? 'authorized' : 'pending';
    const row = sessionRow({ created_at: DAYS_AGO(days), status, payment, ...order });
    const { container, requests, fetchStub } = setup([row], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(requests.some(({ url }) => url.includes('/v2/checkout/orders/'))).toBe(read);
  });

  it('does nothing without a PayPal provider in medusa-config.ts', async () => {
    const { container, registrations, queries, requests, fetchStub } = setup([sessionRow()], {});
    Object.assign(registrations, configRegistrationOf());
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect([queries, requests]).toEqual([[], []]);
  });

  it('voids an orphaned authorization through the Medusa payment and logs it', async () => {
    const payment = paymentRow();
    const { container, canceled, logs, requests, fetchStub } = setup([sessionRow({ payment })], {
      ORDER1: ORPHAN_AUTH,
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({ canceled, logs, posts: requests.filter(({ method }) => method === 'POST').length }).toEqual({
      canceled: ['pay_1'],
      logs: [expect.stringMatching(/^info \[paypal\] reconciliation voided authorization AUTH1/)],
      posts: 1,
    });
  });

  it('voids an orphaned authorization at PayPal when Medusa has no payment', async () => {
    const { container, canceled, logs, requests, fetchStub } = setup([sessionRow()], { ORDER1: ORPHAN_AUTH });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({ canceled, logs: logs.length, void: requests.find(({ url }) => url.endsWith('/void')) }).toEqual({
      canceled: [],
      logs: 1,
      void: {
        method: 'POST',
        url: 'https://api-m.sandbox.paypal.com/v2/payments/authorizations/AUTH1/void',
        requestId: expect.stringMatching(/^payses_1-void-[0-9a-f-]{36}$/),
      },
    });
  });

  it('alerts with a fixed prefix and JSON for a capture without an order', async () => {
    const order = paypalOrder({ captures: [capture('COMPLETED')] });
    const { container, logs, fetchStub } = setup([sessionRow()], { ORDER1: order });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([
      `error [paypal] ALERT reconciliation capture-without-order ${JSON.stringify({
        session_id: 'payses_1',
        paypal_order_id: 'ORDER1',
        authorization_id: null,
        capture_id: 'CAP1',
        payment_id: null,
        order_id: null,
      })}`,
    ]);
  });

  it('warns about authorizations still uncaptured after two days', async () => {
    const payment = paymentRow({ created_at: HOURS_AGO(60).toISOString() });
    const { container, logs, fetchStub } = setup([sessionRow({ payment, ...withOrder })], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 60)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([expect.stringMatching(/^warn \[paypal\] Payment pay_1 .*3-day honor period/)]);
  });

  it('logs a warning for an order PayPal does not know and continues with the rest', async () => {
    const rows = [sessionRow({ id: 'payses_bad', data: { paypal_order_id: 'BAD' } }), sessionRow()];
    const { container, logs, fetchStub } = setup(rows, { BAD: 404, ORDER1: ORPHAN_AUTH });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([
      expect.stringMatching(/^warn \[paypal\] reconciliation failed for session payses_bad/),
      expect.stringMatching(/^info \[paypal\] reconciliation voided authorization AUTH1/),
    ]);
  });

  it('skips the run while the previous one still holds the lock, and reads nothing', async () => {
    const { container, registrations, logs, queries, requests, fetchStub } = setup([sessionRow()], {});
    vi.stubGlobal('fetch', fetchStub);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers lockingOf()
    const locking = registrations[Modules.LOCKING] as ReturnType<typeof lockingOf>;
    await locking.acquire('paypal-reconciliation');

    await reconcilePayPalPayments(container, ENV);

    expect({ logs, queries, requests }).toEqual({
      logs: [
        'warn [paypal] lock paypal-reconciliation not acquired: Error: Failed to acquire lock for key "paypal-reconciliation"',
        'warn [paypal] reconciliation skipped: the previous run is still going (Failed to acquire lock for key "paypal-reconciliation")',
      ],
      queries: [],
      requests: [],
    });
  });

  it('releases the lock after the run, also after a failure', async () => {
    const { container, registrations, fetchStub } = setup([sessionRow()], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers lockingOf()
    const locking = registrations[Modules.LOCKING] as ReturnType<typeof lockingOf>;
    const execute = vi.spyOn(locking, 'execute');
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers a graph function
    const graph = registrations[ContainerRegistrationKeys.QUERY] as { graph: () => Promise<unknown> };
    graph.graph = async () => {
      throw new MedusaError(MedusaError.Types.DB_ERROR, 'database down');
    };

    await expect(reconcilePayPalPayments(container, ENV)).rejects.toThrow('database down');

    // execute, not acquire: on Postgres a row of an acquire that a restart left would stop every later run
    expect({ keys: execute.mock.calls.map(([key]) => key), held: [...locking.held] }).toEqual({
      keys: ['paypal-reconciliation'],
      held: [],
    });
  });

  // With the Postgres locking provider every running execute pins a connection of the pool (knex default max 10) for its
  // whole job. The plugin holds a fixed share whatever mix of hourly run and webhooks runs: the run key, and at most
  // 2 chains of sessions (execute-once.ts)
  it('runs at most 3 locked jobs at once while the run and several webhooks reconcile sessions', async () => {
    const ids = ['payses_1', 'payses_2', 'payses_3', 'payses_4', 'payses_5', 'payses_6'];
    const { container, registrations, fetchStub } = setup(
      ids.map((id) => sessionRow({ id })),
      { ORDER1: paypalOrder({}) },
    );
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      // timers are faked here: let the other jobs start meanwhile
      await vi.advanceTimersByTimeAsync(20);
      return fetchStub(url, init);
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers lockingOf()
    const locking = registrations[Modules.LOCKING] as ReturnType<typeof lockingOf>;
    const execute = locking.execute.bind(locking);
    let running = 0;
    let most = 0;
    locking.execute = async (key, job) => {
      running++;
      most = Math.max(most, running);
      try {
        return await execute(key, job);
      } finally {
        running--;
      }
    };
    const webhook = (id: string) =>
      reconcilePayPalSessionsOf(container, { session_ids: [id], paypal_ids: [] }, ENV, new Date());

    await Promise.all([reconcilePayPalPayments(container, ENV), ...ids.map((id) => webhook(id))]);

    expect(most).toBeLessThanOrEqual(3);
  });

  it('says so when a lock of the run is lost or not released after the run', async () => {
    const { container, registrations, logs, fetchStub } = setup([], {});
    vi.stubGlobal('fetch', fetchStub);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers lockingOf()
    const locking = registrations[Modules.LOCKING] as ReturnType<typeof lockingOf>;
    locking.execute = async (_key, job) => {
      await job();
      return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'lease lost'));
    };

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((line) => line.includes('paypal-reconciliation'))).toEqual([
      'warn [paypal] lock paypal-reconciliation was lost or could not be released after the job: Error: lease lost',
    ]);
  });
});
