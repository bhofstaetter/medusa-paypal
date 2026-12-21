import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configRegistrationOf } from '../../paypal-checkout/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  capture,
  outcomesOf,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { reconcilePayPalSessionsOf } from '../lib/reconcile';
import { heldLocksOf, lockKeysOf } from './medusa-modules';

const DAYS_AGO = (days: number) => HOURS_AGO(days * 24).toISOString();

const ORPHAN_AUTH = paypalOrder({ authorizations: [authorization('CREATED')] });

const letOtherJobsStart = async () => vi.advanceTimersByTimeAsync(20);

describe('reconcilePayPalPayments', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  it('does nothing without a PayPal provider in medusa-config.ts', async () => {
    const { container, registrations, queries, requests, fetchStub } = setup([sessionRow()], {});
    Object.assign(registrations, configRegistrationOf());
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect([queries, requests]).toEqual([[], []]);
  });

  it('voids an orphaned authorization at PayPal when Medusa has no payment', async () => {
    const { container, canceled, logs, requests, fetchStub } = setup([sessionRow()], { ORDER1: ORPHAN_AUTH });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    const requestId: unknown = expect.stringMatching(/^payses_1-void-[0-9a-f-]{36}$/);
    expect({ canceled, logs: logs.length, void: requests.find(({ url }) => url.endsWith('/void')) }).toEqual({
      canceled: [],
      logs: 1,
      void: {
        method: 'POST',
        url: 'https://api-m.sandbox.paypal.com/v2/payments/authorizations/AUTH1/void',
        requestId,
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
    const { container, locking, logs, queries, requests, fetchStub } = setup([sessionRow()], {});
    vi.stubGlobal('fetch', fetchStub);
    await locking.acquire('paypal-reconciliation');

    const run = reconcilePayPalPayments(container, ENV);
    await vi.advanceTimersByTimeAsync(1000);
    await run;

    expect({ logs, queries, requests }).toEqual({
      logs: [
        'warn [paypal] lock paypal-reconciliation not acquired: Error: Timed-out acquiring lock.',
        'warn [paypal] reconciliation skipped: the previous run is still going (Timed-out acquiring lock.)',
      ],
      queries: [],
      requests: [],
    });
  });

  it('releases the lock after the run, also after a failure, and takes it with execute: on Postgres a row of an acquire that a restart left would stop every later run', async () => {
    const rows = [sessionRow()];
    const { container, registrations, locking, fetchStub } = setup(rows, { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);
    // oxlint-disable-next-line vitest/no-restricted-vi-methods -- Zahl und Schlüssel der Sperren, Spy auf das echte Locking-Modul
    const execute = vi.spyOn(locking, 'execute');
    const heldAtRead: string[][] = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setup registers a graph function
    const graph = registrations[ContainerRegistrationKeys.QUERY] as { graph: () => Promise<unknown> };
    graph.graph = async () => {
      heldAtRead.push(await heldLocksOf(locking, lockKeysOf(rows)));
      return Promise.reject(new MedusaError(MedusaError.Types.DB_ERROR, 'database down'));
    };

    await expect(reconcilePayPalPayments(container, ENV)).rejects.toThrow('database down');

    expect({
      keys: execute.mock.calls.map(([key]) => key),
      heldAtRead,
      heldAfter: await heldLocksOf(locking, lockKeysOf(rows)),
    }).toEqual({
      keys: ['paypal-reconciliation'],
      heldAtRead: [['paypal-reconciliation']],
      heldAfter: [],
    });
  });

  // Each held lock pins a connection of the Postgres locking provider's knex pool (default max 10), https://knexjs.org/guide/#pool
  it('holds or waits for at most 3 locks at once, the run key and 2 chains of sessions (execute-once.ts), while the run and several webhooks reconcile sessions', async () => {
    const ids = ['payses_1', 'payses_2', 'payses_3', 'payses_4', 'payses_5', 'payses_6'];
    const rows = ids.map((id) => sessionRow({ id }));
    const { container, locking, fetchStub } = setup(rows, { ORDER1: paypalOrder({}) });
    let mostHeld = 0;
    let running = 0;
    let mostRunning = 0;
    const execute = locking.execute.bind(locking);
    locking.execute = async (keys, job, args) => {
      running++;
      mostRunning = Math.max(mostRunning, running);
      try {
        return await execute(keys, job, args);
      } finally {
        running--;
      }
    };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      await letOtherJobsStart();
      mostHeld = Math.max(mostHeld, (await heldLocksOf(locking, lockKeysOf(rows))).length);
      return fetchStub(url, init);
    });
    const webhook = (id: string) =>
      reconcilePayPalSessionsOf(container, { session_ids: [id], paypal_ids: [] }, ENV, new Date());

    await Promise.all([reconcilePayPalPayments(container, ENV), ...ids.map((id) => webhook(id))]);

    expect({ mostHeld, mostRunning }).toEqual({ mostHeld: 3, mostRunning: 3 });
  });

  it('says so when a lock of the run is lost or not released after the run', async () => {
    const { container, locking, logs, fetchStub } = setup([], {});
    vi.stubGlobal('fetch', fetchStub);
    const execute = locking.execute.bind(locking);
    locking.execute = async (keys, job, args) => {
      await execute(keys, job, args);
      return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'lease lost'));
    };

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((line) => line.includes('paypal-reconciliation'))).toEqual([
      'warn [paypal] lock paypal-reconciliation was lost or could not be released after the job: Error: lease lost',
    ]);
  });
});
