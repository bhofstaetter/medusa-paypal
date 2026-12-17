import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configRegistrationOf } from '../../paypal-checkout/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  capture,
  outcomesOf,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
  withCanceledOrder,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

const DAYS_AGO = (days: number) => HOURS_AGO(days * 24).toISOString();

const ORPHAN_AUTH = {
  id: 'ORDER1',
  status: 'COMPLETED',
  purchase_units: [{ payments: { authorizations: [{ id: 'AUTH1', status: 'CREATED' }] } }],
};

describe('reconcilePayPalPayments', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('queries PayPal sessions of the last 30 days and paid sessions of the last 180 days', async () => {
    const { container, queries, fetchStub } = setup([], {});
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(queries).toEqual([
      {
        entity: 'payment_session',
        fields: expect.any(Array),
        filters: { provider_id: 'pp_paypal_paypal', created_at: { $gte: new Date('2025-12-11T12:00:00Z') } },
      },
      {
        entity: 'payment_session',
        fields: expect.any(Array),
        filters: {
          provider_id: 'pp_paypal_paypal',
          status: 'authorized',
          created_at: { $gte: new Date('2025-07-14T12:00:00Z') },
        },
      },
    ]);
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

  it('reads the PayPal order of a session both lookups find only once', async () => {
    const row = sessionRow({ status: 'authorized', payment: paymentRow(), ...withOrder });
    const { container, requests, fetchStub } = setup([row], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(requests.filter(({ url }) => url.includes('/v2/checkout/orders/'))).toHaveLength(1);
  });

  const capturedSince = (days: number) => paymentRow({ created_at: DAYS_AGO(days), captured_at: DAYS_AGO(days) });

  it.each([
    ['an uncaptured payment older than 30 days', 40, paymentRow({ created_at: DAYS_AGO(40) }), 0],
    ['an uncaptured payment exactly 30 days old', 30, paymentRow({ created_at: DAYS_AGO(30) }), 2],
    ['an old payment canceled 29 days ago', 40, paymentRow({ created_at: DAYS_AGO(40), canceled_at: DAYS_AGO(29) }), 1],
    [
      'an old payment canceled exactly 30 days ago',
      40,
      paymentRow({ created_at: DAYS_AGO(40), canceled_at: DAYS_AGO(30) }),
      1,
    ],
    ['an old payment canceled 31 days ago', 40, paymentRow({ created_at: DAYS_AGO(40), canceled_at: DAYS_AGO(31) }), 0],
    ['a captured payment exactly 180 days old', 180, capturedSince(180), 2],
    ['a captured payment older than 180 days', 180.01, capturedSince(180.01), 0],
    ['no payment older than 7 days', 8, null, 0],
    ['no payment exactly 7 days old', 7, null, 1],
    ['no payment of the last 7 days', 6, null, 1],
  ])('reads the PayPal order of a session with %s', async (_name, days, payment, reads) => {
    const row = sessionRow({ created_at: DAYS_AGO(days), status: payment ? 'authorized' : 'pending', payment });
    const { container, requests, fetchStub } = setup([row], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(requests.filter(({ url }) => url.includes('/v2/checkout/orders/'))).toHaveLength(reads);
  });

  it.each([
    ['older than 7 days', 8, 1],
    ['exactly 30 days old', 30, 1],
    ['older than 30 days', 30.01, 0],
  ])('reads the PayPal order of a session with an order but no payment %s', async (_name, days, reads) => {
    const row = sessionRow({ created_at: DAYS_AGO(days), status: 'pending', payment: null, ...withOrder });
    const { container, requests, fetchStub } = setup([row], { ORDER1: paypalOrder({}) });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(requests.filter(({ url }) => url.includes('/v2/checkout/orders/'))).toHaveLength(reads);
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
    const order = {
      id: 'ORDER1',
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [{ id: 'CAP1', status: 'COMPLETED' }] } }],
    };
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
      ORDER1: {
        ...ORPHAN_AUTH,
        purchase_units: [
          {
            payments: {
              authorizations: [{ id: 'AUTH1', status: 'CREATED', create_time: HOURS_AGO(60).toISOString() }],
            },
          },
        ],
      },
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
});
