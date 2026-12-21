import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  canceledOrderSince,
  capture,
  outcomesOf,
  paymentRow,
  paypalOrder,
  refund,
  sessionRow,
  setup,
  withCanceledOrder,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

const captured = paymentRow({ captured_at: HOURS_AGO(4).toISOString() });
const linkMetadata = { payment_link_token: 'token' };
const undatedCapture = (status: string) => {
  const { create_time: _created, ...rest } = capture(status);
  return rest;
};

const CASES: [name: string, row: Record<string, unknown>, order: object, outcomes: string[]][] = [
  [
    'nothing for a captured payment PayPal confirms',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ authorizations: [authorization('CAPTURED')], captures: [capture('COMPLETED')] }),
    [],
  ],
  [
    'nothing for a fresh authorized payment',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED')] }),
    [],
  ],
  [
    'nothing for a refund Medusa knows about',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 3 }] }, ...withOrder }),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')], refunds: [refund('3.00')] }),
    [],
  ],
  ['nothing for an unapproved PayPal order', sessionRow(), paypalOrder({}, 'CREATED'), []],
  [
    'a: heals an old active authorization without an order',
    sessionRow(),
    paypalOrder({ authorizations: [authorization('CREATED', 3)] }),
    ['info'],
  ],
  [
    'a: alerts a pending authorization without an order instead of voiding it',
    sessionRow(),
    paypalOrder({ authorizations: [authorization('PENDING', 3)] }),
    ['payment-pending-without-order'],
  ],
  [
    'a: leaves a young authorization without an order alone',
    sessionRow(),
    paypalOrder({ authorizations: [authorization('PENDING', 0.5)] }),
    [],
  ],
  [
    'b: alerts a pending capture without an order as pending, not as money to refund',
    sessionRow(),
    paypalOrder({ authorizations: [authorization('CAPTURED')], captures: [capture('PENDING')] }),
    ['payment-pending-without-order'],
  ],
  [
    'b: alerts a completed capture without an order',
    sessionRow(),
    paypalOrder({ authorizations: [authorization('CAPTURED')], captures: [capture('COMPLETED')] }),
    ['capture-without-order'],
  ],
  [
    'b: waits one hour after the session before alerting a capture without an order',
    sessionRow({ created_at: HOURS_AGO(0.5).toISOString() }),
    // PayPal sends create_time on captures; this is the fallback for a capture without it
    paypalOrder({ captures: [undatedCapture('PENDING')] }),
    [],
  ],
  [
    'b: measures the hour from the capture when PayPal reports its time',
    sessionRow(),
    paypalOrder({ captures: [capture('PENDING', '10.50', 0.5)] }),
    [],
  ],
  [
    'b: alerts a capture without an order once it is older than an hour',
    sessionRow({ created_at: HOURS_AGO(0.5).toISOString() }),
    paypalOrder({ captures: [capture('COMPLETED', '10.50', 1.5)] }),
    ['capture-without-order'],
  ],
  [
    'i: alerts a canceled order whose capture Medusa did not refund',
    sessionRow({ payment: captured, ...withCanceledOrder }),
    paypalOrder({ captures: [capture('COMPLETED', '10.50')] }),
    ['canceled-order-not-refunded'],
  ],
  [
    'i: alerts a canceled order whose capture Medusa refunded only partly',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 3 }] }, ...withCanceledOrder }),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '10.50')], refunds: [refund('3.00')] }),
    ['canceled-order-not-refunded'],
  ],
  [
    'i: accepts a canceled order Medusa refunded in full',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 10.5 }] }, ...withCanceledOrder }),
    paypalOrder({ captures: [capture('REFUNDED', '10.50')], refunds: [refund('10.50')] }),
    [],
  ],
  [
    'i: accepts a canceled order PayPal holds no capture for',
    sessionRow({ payment: paymentRow({ canceled_at: HOURS_AGO(2).toISOString() }), ...withCanceledOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    [],
  ],
  [
    'i: only logs a canceled order whose authorization PayPal did not void while the cancel is younger than an hour',
    sessionRow({ payment: paymentRow(), ...canceledOrderSince(0.5) }),
    paypalOrder({ authorizations: [authorization('CREATED', 2)] }),
    ['info'],
  ],
  [
    'i: alerts a canceled order without canceled_at whose authorization PayPal did not void',
    sessionRow({
      payment: paymentRow(),
      payment_collection: { order: { id: 'order_1', status: 'canceled', canceled_at: null } },
    }),
    paypalOrder({ authorizations: [authorization('CREATED', 2)] }),
    ['canceled-order-authorization-open'],
  ],
  [
    'i: detects a canceled order by its status alone',
    sessionRow({
      payment: captured,
      payment_collection: { order: { id: 'order_1', status: 'canceled', canceled_at: null } },
    }),
    paypalOrder({ captures: [capture('COMPLETED', '10.50')] }),
    ['canceled-order-not-refunded'],
  ],
  [
    'i: detects a canceled order by canceled_at alone',
    sessionRow({
      payment: captured,
      payment_collection: { order: { id: 'order_1', status: 'pending', canceled_at: HOURS_AGO(1).toISOString() } },
    }),
    paypalOrder({ captures: [capture('COMPLETED', '10.50')] }),
    ['canceled-order-not-refunded'],
  ],
  [
    'c: alerts a payment captured in Medusa but not at PayPal',
    sessionRow({ payment: captured, ...withOrder }),
    paypalOrder({ captures: [capture('DECLINED')] }),
    ['capture-missing-at-paypal'],
  ],
  [
    'd: alerts a completed capture Medusa never recorded',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CAPTURED')], captures: [capture('COMPLETED')] }),
    ['capture-not-recorded'],
  ],
  [
    'e: alerts a refund made outside Medusa',
    sessionRow({ payment: { ...captured, refunds: [{ amount: 1 }] }, ...withOrder }),
    paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')], refunds: [refund('1.00'), refund('2.50')] }),
    ['refund-not-recorded'],
  ],
  [
    'f: alerts an authorized payment whose authorization was voided',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    ['authorization-lost-at-paypal'],
  ],
  [
    'f: alerts an authorized payment whose authorization was denied',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({ authorizations: [authorization('DENIED')] }),
    ['authorization-lost-at-paypal'],
  ],
  [
    'f: alerts an authorized payment whose PayPal order was voided',
    sessionRow({ payment: paymentRow(), ...withOrder }),
    paypalOrder({}, 'VOIDED'),
    ['authorization-lost-at-paypal'],
  ],
  [
    'f: alerts a lost authorization of a payment link as its own kind',
    sessionRow({ payment: paymentRow(), payment_collection: { metadata: linkMetadata, order: { id: 'order_1' } } }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    ['authorization-lost-at-paypal-payment-link'],
  ],
  [
    'f: keeps the checkout kind for a collection with other metadata',
    sessionRow({ payment: paymentRow(), payment_collection: { metadata: { note: 'x' }, order: { id: 'order_1' } } }),
    paypalOrder({ authorizations: [authorization('VOIDED')] }),
    ['authorization-lost-at-paypal'],
  ],
  [
    'g: alerts a canceled payment that PayPal captured',
    sessionRow({ payment: paymentRow({ canceled_at: HOURS_AGO(4).toISOString() }), ...withOrder }),
    paypalOrder({ captures: [capture('COMPLETED')] }),
    ['capture-after-cancel'],
  ],
  [
    'h: warns about an authorization uncaptured after two days',
    sessionRow({ payment: paymentRow({ created_at: HOURS_AGO(49).toISOString() }), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 49)] }),
    ['warn'],
  ],
  [
    'h: warns about an uncaptured payment link authorization like a checkout one',
    sessionRow({
      payment: paymentRow({ created_at: HOURS_AGO(49).toISOString() }),
      payment_collection: { metadata: linkMetadata, order: { id: 'order_1' } },
    }),
    paypalOrder({ authorizations: [authorization('CREATED', 49)] }),
    ['warn'],
  ],
  [
    'h: stays quiet one day before the warning',
    sessionRow({ payment: paymentRow({ created_at: HOURS_AGO(30).toISOString() }), ...withOrder }),
    paypalOrder({ authorizations: [authorization('CREATED', 30)] }),
    [],
  ],
];

describe('reconcilePayPalPayments findings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(CASES)('%s', async (_name, row, order, outcomes) => {
    const { container, logs, fetchStub } = setup([row], { ORDER1: order });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(outcomesOf(logs)).toEqual(outcomes);
  });
});
