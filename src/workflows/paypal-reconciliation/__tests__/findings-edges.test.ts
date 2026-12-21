import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { orderOf, refundOf } from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  capture,
  outcomesOf,
  paymentRow,
  paypalOrder,
  refund,
  sessionRow,
  historyRoute,
  searchRoute,
  setup,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

type Payments = NonNullable<Parameters<typeof paypalOrder>[0]>;

const capturedAt = HOURS_AGO(4).toISOString();
const captured = paymentRow({ captured_at: capturedAt });
const canceled = paymentRow({ canceled_at: capturedAt });
const refundRow = (status: string, hoursAgo: number) => ({
  amount: 1,
  status,
  updated_at: HOURS_AGO(hoursAgo).toISOString(),
});
const old = (overrides: Record<string, unknown> = {}) =>
  paymentRow({ created_at: HOURS_AGO(60).toISOString(), ...overrides });
const authorizationWithoutTimes = (status: string) => {
  const recorded: ReturnType<typeof authorization> &
    Pick<NonNullable<NonNullable<Payments['authorizations']>[0]>, 'expiration_time'> = authorization(status);
  const { create_time: _created, expiration_time: _expires, ...rest } = recorded;
  return rest;
};
// Deliberately partial: a purchase unit holding only these keys
const order = (unit: object, status = 'COMPLETED') => ({ ...orderOf(status), id: 'ORDER1', purchase_units: [unit] });
const refundWith = (status: string, value: string) => ({
  ...refundOf(status),
  id: 'REF1',
  amount: { currency_code: 'EUR', value },
});

// Deliberately partial: a refund PayPal sent without an amount
const withoutAmount = ({ amount: _amount, ...rest }: ReturnType<typeof refund>) => rest;

// Deliberately malformed: an order without purchase units
const { purchase_units: _units, ...withoutPurchaseUnits } = orderOf('COMPLETED');

const CASES: [name: string, row: Record<string, unknown>, order: object, outcomes: string[]][] = [
  ['a: waits exactly one hour', sessionRow(), paypalOrder({ authorizations: [authorization('CREATED', 1)] }), []],
  [
    'h: stays quiet at exactly two days',
    sessionRow({ payment: paymentRow({ created_at: HOURS_AGO(48).toISOString() }), ...withOrder }),
    paypalOrder({ authorizations: [authorizationWithoutTimes('CREATED')] }),
    [],
  ],
  [
    'h: warns just after two days measured from the payment',
    sessionRow({ payment: paymentRow({ created_at: HOURS_AGO(49).toISOString() }), ...withOrder }),
    paypalOrder({ authorizations: [authorizationWithoutTimes('CREATED')] }),
    ['warn'],
  ],
  [
    'e: tolerates a refund of half a cent more',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')], refunds: [refund('0.005')] }),
    [],
  ],
  [
    'e: alerts a refund of one cent more',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')], refunds: [refund('0.01')] }),
    ['refund-not-recorded'],
  ],
  [
    'e: compares a half-cent Medusa refund with the cent PayPal refunded',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 107.005 }] }, ...withOrder }),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')], refunds: [refund('107.01')] }),
    [],
  ],
  [
    'e: rounds each Medusa refund to the cent PayPal refunded',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 30.004 }, { amount: 30.004 }] }, ...withOrder }),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')], refunds: [refund('30.00'), refund('30.00')] }),
    [],
  ],
  ...[
    { name: 'a pending and an older pending', rows: [refundRow('pending', 0.1), refundRow('pending', 1)], alerts: [] },
    { name: 'a pending and a newer pending', rows: [refundRow('pending', 1), refundRow('pending', 0.1)], alerts: [] },
    { name: 'an old pending', rows: [refundRow('pending', 1)], alerts: ['refund-missing-at-paypal'] },
    { name: 'a booked', rows: [refundRow('succeeded', 0.1)], alerts: ['refund-missing-at-paypal'] },
  ].map(({ name, rows, alerts }): [string, ReturnType<typeof sessionRow>, object, string[]] => [
    `e: compares ${name} refund in Medusa with PayPal, which shows none`,
    sessionRow({ payment: { ...captured, refunds: rows }, ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')] }),
    alerts,
  ]),
  [
    'e: counts a refund without amount as zero',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')], refunds: [withoutAmount(refund('1.00'))] }),
    [],
  ],
  [
    'ignores failed and cancelled PayPal refunds',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({
      captures: [capture('COMPLETED')],
      refunds: [refundWith('FAILED', '5.00'), refundWith('CANCELLED', '5.00')],
    }),
    [],
  ],
  [
    'counts completed and pending PayPal refunds',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')], refunds: [refundWith('PENDING', '5.00')] }),
    ['refund-not-recorded'],
  ],
  [
    'copes with an order without purchase units',
    sessionRow({ payment: captured, ...withOrder }),
    withoutPurchaseUnits,
    ['capture-missing-at-paypal'],
  ],
  [
    'copes with an order with an empty purchase unit list',
    sessionRow({ payment: captured, ...withOrder }),
    { ...orderOf('COMPLETED'), purchase_units: [] },
    ['capture-missing-at-paypal'],
  ],
  [
    'copes with a purchase unit without payments',
    sessionRow({ payment: captured, ...withOrder }),
    order({}),
    ['capture-missing-at-paypal'],
  ],
  [
    'copes with payments that only hold captures',
    sessionRow({ payment: captured, ...withOrder }),
    order({ payments: { captures: [capture('COMPLETED')] } }),
    [],
  ],
  [
    'copes with payments that only hold authorizations',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    order({ payments: { authorizations: [authorization('CREATED')] } }),
    [],
  ],
  [
    'copes with payments that only hold refunds',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 1 }] }, ...withOrder }),
    order({ payments: { refunds: [refund('1.00')] } }),
    ['capture-missing-at-paypal'],
  ],
  [
    'b: alerts a partially refunded capture without an order',
    sessionRow(),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')] }),
    ['capture-without-order'],
  ],
  [
    'b: ignores a refunded capture without an order',
    sessionRow(),
    paypalOrder({ captures: [capture('REFUNDED')] }),
    [],
  ],
  [
    'c: counts a fully refunded capture as settled',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 10 }] }, ...withOrder }),
    paypalOrder({ captures: [capture('REFUNDED')], refunds: [refund('10.00')] }),
    [],
  ],
  [
    'c: does not count a pending capture as settled',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('PENDING')] }),
    ['capture-missing-at-paypal'],
  ],
  [
    'f: ignores a voided authorization next to an active one',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED'), authorization('CREATED')] }),
    [],
  ],
  [
    'f: alerts when one of several authorizations died',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED'), authorization('CAPTURED')] }),
    ['authorization-lost-at-paypal'],
  ],
  [
    'f: prefers the capture over a voided authorization',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED')], captures: [capture('COMPLETED')] }),
    ['capture-not-recorded'],
  ],
  [
    'f: stays quiet while PayPal holds nothing against the payment',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({}),
    [],
  ],
  ['f: ignores a session without payment', sessionRow(), paypalOrder({}, 'VOIDED'), []],
  [
    'f: ignores a captured payment',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    ['capture-missing-at-paypal'],
  ],
  [
    'f: ignores a canceled payment',
    sessionRow({ payment: canceled, ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    [],
  ],
  [
    'f: does not add an uncaptured warning to a lost authorization',
    sessionRow({ payment: old(), ...withOrder }),
    paypalOrder({}, 'VOIDED'),
    ['authorization-lost-at-paypal'],
  ],
  [
    'g: alerts a canceled payment without order that PayPal captured',
    sessionRow({ payment: canceled }),
    paypalOrder({ captures: [capture('COMPLETED')] }),
    ['capture-after-cancel'],
  ],
  [
    'h: ignores an old canceled payment',
    sessionRow({ payment: old({ canceled_at: capturedAt }), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 60)] }),
    [],
  ],
  [
    'h: ignores an old captured payment',
    sessionRow({ payment: old({ captured_at: capturedAt }), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 60)] }),
    ['capture-missing-at-paypal'],
  ],
  [
    'alerts an order whose authorization Medusa never recorded',
    sessionRow({ ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 60)] }),
    ['payment-not-recorded'],
  ],
  [
    'alerts an order whose capture Medusa never recorded',
    sessionRow({ ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED', '250.00', 5)] }),
    ['payment-not-recorded'],
  ],
  [
    'waits for PayPal on a pending authorization of an order without recorded payment',
    sessionRow({ ...withOrder }),
    paypalOrder({ authorizations: [authorization('PENDING', 60)] }),
    [],
  ],
  [
    'waits for PayPal on a pending capture of an order without recorded payment',
    sessionRow({ ...withOrder }),
    paypalOrder({ captures: [capture('PENDING', '250.00', 60)] }),
    [],
  ],
  [
    'waits an hour before alerting an order without recorded payment',
    sessionRow({ ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED', '250.00', 0.5)] }),
    [],
  ],
  [
    'h: ignores an old authorization next to a pending capture',
    sessionRow({ payment: old(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 60)], captures: [capture('PENDING')] }),
    [],
  ],
];

describe('reconcilePayPalPayments finding edges', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(CASES)('%s', async (_name, row, paypal, outcomes) => {
    const { container, logs, fetchStub } = setup([row], { ORDER1: paypal });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(outcomesOf(logs)).toEqual(outcomes);
  });

  it('reports the holding capture, not a later settled one, in the alert', async () => {
    const { container, logs, fetchStub } = setup([sessionRow()], {
      ORDER1: paypalOrder({
        captures: [
          { ...capture('PENDING'), id: 'CAPP' },
          { ...capture('COMPLETED'), id: 'CAPC' },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([expect.stringContaining('"capture_id":"CAPP"')]);
  });

  it.each([
    ['authorization', { authorizations: [authorization('PENDING', 3)] }],
    ['capture', { captures: [capture('PENDING', '10.50', 3)] }],
  ])('voids nothing for a pending %s without an order', async (_name, payments) => {
    const {
      container,
      canceled: canceledPayments,
      requests,
      fetchStub,
    } = setup([sessionRow()], {
      ORDER1: paypalOrder(payments),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({
      canceledPayments,
      posts: requests.filter(({ url }) => url.includes('/v2/')).map(({ method }) => method),
    }).toEqual({
      canceledPayments: [],
      posts: ['GET', 'GET'],
    });
  });

  it('voids at PayPal instead of canceling a payment that is already canceled', async () => {
    const {
      container,
      canceled: canceledPayments,
      requests,
      fetchStub,
    } = setup([sessionRow({ payment: canceled })], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 3)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({ canceledPayments, voids: requests.filter(({ url }) => url.endsWith('/void')).length }).toEqual({
      canceledPayments: [],
      voids: 1,
    });
  });
});

describe('reconcilePayPalPayments configuration and input', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does nothing without a PayPal provider in medusa-config.ts, whatever the environment says', async () => {
    const { container, registrations, queries, requests, fetchStub } = setup([sessionRow()], {});
    Object.assign(registrations, configRegistrationOf());
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, { PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 'secret' });

    expect([queries, requests]).toEqual([[], []]);
  });

  it.each([
    ['production', 'https://api-m.paypal.com'],
    ['sandbox', 'https://api-m.sandbox.paypal.com'],
    [undefined, 'https://api-m.sandbox.paypal.com'],
  ])('talks to %s PayPal at %s as the provider options say', async (environment, baseUrl) => {
    const { container, registrations, requests, fetchStub } = setup([sessionRow()], { ORDER1: paypalOrder({}) });
    Object.assign(registrations, configRegistrationOf(providerEntryOf({ environment })));
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, {
      PAYPAL_ENVIRONMENT: 'production' === environment ? 'sandbox' : 'production',
    });

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${baseUrl}/v1/oauth2/token`,
      `GET ${baseUrl}${searchRoute().slice('GET '.length)}`,
      `GET ${baseUrl}${historyRoute().slice('GET '.length)}`,
      `GET ${baseUrl}/v2/checkout/orders/ORDER1`,
    ]);
  });

  it.each([
    ['missing', {}],
    ['empty', { paypal_order_id: '' }],
    ['not a string', { paypal_order_id: 5 }],
  ])('skips a session whose PayPal order id is %s', async (_name, data) => {
    const { container, logs, requests, fetchStub } = setup([sessionRow({ data })], {});
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({ logs, orderReads: requests.filter(({ url }) => url.includes('/orders/')) }).toEqual({
      logs: [],
      orderReads: [],
    });
  });

  it('names the failed PayPal operation in the error log', async () => {
    const { container, logs, fetchStub } = setup([sessionRow()], { ORDER1: 400 });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([
      'error [paypal] reconciliation failed for session payses_1: PayPal get order failed: 400 UNKNOWN',
    ]);
  });

  it('names the void operation when voiding at PayPal fails', async () => {
    const { container, logs, fetchStub } = setup([sessionRow()], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 3)] }),
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      url.endsWith('/void') ? new Response('{}', { status: 422 }) : fetchStub(url, init),
    );

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual([
      'error [paypal] reconciliation failed for session payses_1: PayPal void failed: 422 UNKNOWN',
    ]);
  });

  it('logs a failure that is not an Error as unknown', async () => {
    const { container, logs, fetchStub } = setup([sessionRow()], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 3)] }),
    });
    const connectionLostInBody = new ReadableStream({ start: (body) => body.error('boom') });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      url.endsWith('/void') ? new Response(connectionLostInBody) : fetchStub(url, init),
    );

    await reconcilePayPalPayments(container, ENV);

    expect(logs).toEqual(['error [paypal] reconciliation failed for session payses_1: unknown']);
  });
});
