import { describe, expect, it } from 'vitest';

import { authorizationOf, captureOf, orderOf as recordedOrderOf, refundOf } from '../../../providers/paypal/_testing';
import { NOW, paymentStateOf, sessionStateOf } from '../_testing';
import { HEAL_AFTER_MS, classify, refundsToRecordOf } from '../lib/classify';
import type { PayPalOrderState } from '../lib/types';

const agoMs = (ms: number) => new Date(NOW.getTime() - ms);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const money = (value: string) => ({ currency_code: 'EUR', value });
const orderOf = (payments: object = {}, purchaseUnits?: PayPalOrderState['purchase_units']): PayPalOrderState => ({
  ...recordedOrderOf('COMPLETED'),
  purchase_units: purchaseUnits ?? [{ payments }],
});
// A refund made in PayPal's dashboard: the recorded refund without the custom_id the plugin sets
const dashboardRefund = (status = 'COMPLETED', value = '1.00') => {
  const { custom_id: _medusaMarker, ...refund } = refundOf(status);
  return { ...refund, amount: money(value) };
};
const refunded = (value: string) => dashboardRefund('COMPLETED', value);
const paypalCaptureOf = (status: string, value: string, extra: object = {}) => ({
  ...captureOf(status),
  amount: money(value),
  ...extra,
});
// An authorization created ageMs ago, expiring 29 days after as PayPal sets it
const authorizationAt = (ageMs: number, status = 'CREATED', extra: object = {}) => ({
  ...authorizationOf(status),
  create_time: agoMs(ageMs).toISOString(),
  expiration_time: agoMs(ageMs - 29 * 24 * HOUR).toISOString(),
  ...extra,
});

// Deliberately malformed: an order without purchase units
const { purchase_units: _units, ...withoutPurchaseUnits } = recordedOrderOf('COMPLETED');

describe('classify tolerance boundaries', () => {
  it('does not report a refund PayPal booked exactly the tolerance above Medusa', () => {
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '10.00')], refunds: [refunded('0.005')] });

    expect(classify(sessionStateOf(), order, NOW)).not.toContain('refund-not-recorded');
  });

  it('does not report a refund Medusa has fully recorded', () => {
    const payment = paymentStateOf({ refunded_amount: 1 });
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '10.00')], refunds: [refunded('1.00')] });

    expect(classify(sessionStateOf({ payment }), order, NOW)).not.toContain('refund-not-recorded');
  });

  it('reports a refund PayPal booked beyond the tolerance', () => {
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '10.00')], refunds: [refunded('0.01')] });

    expect(classify(sessionStateOf(), order, NOW)).toContain('refund-not-recorded');
  });

  it('ignores PayPal refunds of a session without Medusa payment', () => {
    const order = orderOf({ captures: [paypalCaptureOf('COMPLETED', '10.00')], refunds: [refunded('1.00')] });

    expect(classify(sessionStateOf({ payment: null, order_id: null }), order, NOW)).not.toContain(
      'refund-not-recorded',
    );
  });
});

describe('classify canceled orders', () => {
  const canceled = { order_canceled: true };

  it('reports a canceled order whose capture is not refunded at all', () => {
    const order = orderOf({ captures: [paypalCaptureOf('COMPLETED', '10.00')] });

    expect(classify(sessionStateOf(canceled), order, NOW)).toContain('canceled-order-not-refunded');
  });

  it('does not report a canceled order whose capture Medusa refunded in full', () => {
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '10.00')], refunds: [refunded('10.00')] });

    expect(
      classify(sessionStateOf({ ...canceled, payment: paymentStateOf({ refunded_amount: 10 }) }), order, NOW),
    ).toEqual([]);
  });

  it('does not report a canceled order whose capture PayPal shows as refunded', () => {
    const order = orderOf({ captures: [paypalCaptureOf('REFUNDED', '10.00')], refunds: [refunded('10.00')] });

    expect(
      classify(sessionStateOf({ ...canceled, payment: paymentStateOf({ refunded_amount: 10 }) }), order, NOW),
    ).toEqual([]);
  });

  it('reports only the unrecorded refund of a fully refunded capture', () => {
    const order = orderOf({ captures: [paypalCaptureOf('REFUNDED', '10.00')], refunds: [refunded('10.00')] });

    expect(classify(sessionStateOf(canceled), order, NOW)).toEqual(['refund-not-recorded']);
  });

  it('does not report a capture only the tolerance above the refunded amount', () => {
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '0.005')], refunds: [refunded('0.005')] });

    expect(classify(sessionStateOf(canceled), order, NOW)).not.toContain('canceled-order-not-refunded');
  });

  it('reports a capture beyond the tolerance above the refunded amount', () => {
    const order = orderOf({ captures: [paypalCaptureOf('PARTIALLY_REFUNDED', '0.01')], refunds: [refunded('0.01')] });

    expect(classify(sessionStateOf(canceled), order, NOW)).toContain('canceled-order-not-refunded');
  });
});

const authorizedFor = (ageMs: number, status = 'CREATED') =>
  orderOf({ authorizations: [authorizationAt(ageMs, status)] });

describe('classify a canceled order whose authorization PayPal did not void', () => {
  const notCanceled = { order_canceled: true, payment: paymentStateOf({ captured_at: null }) };

  it('reports the open authorization at the next run instead of an uncaptured one', () => {
    expect(classify(sessionStateOf(notCanceled), authorizedFor(2 * HOUR), NOW)).toEqual([
      'canceled-order-authorization-open',
    ]);
  });

  it.each([false, true])('does not ask to capture it once it is days old (payment link: %s)', (paymentLink) => {
    const session = sessionStateOf({ ...notCanceled, payment_link: paymentLink });

    expect(classify(session, authorizedFor(3 * 24 * HOUR), NOW)).toEqual(['canceled-order-authorization-open']);
  });

  it.each([2 * HOUR, 3 * 24 * HOUR])(
    'stays quiet once the authorization is voided in PayPal while Medusa still lists the payment (%i ms)',
    (ageMs) => {
      const session = sessionStateOf({
        ...notCanceled,
        payment: paymentStateOf({ captured_at: null, created_at: agoMs(ageMs) }),
      });

      expect(classify(session, authorizedFor(ageMs, 'VOIDED'), NOW)).toEqual([]);
    },
  );

  it('leaves an open authorization of an order that is not canceled to the uncaptured check', () => {
    const session = sessionStateOf({ ...notCanceled, order_canceled: false });

    expect(classify(session, authorizedFor(3 * 24 * HOUR), NOW)).toEqual(['authorization-uncaptured']);
  });
});

const orderless = (captureAgeMs: number) =>
  classify(
    sessionStateOf({ order_id: null, payment: null }),
    orderOf({ captures: [paypalCaptureOf('COMPLETED', '10.00', { create_time: agoMs(captureAgeMs).toISOString() })] }),
    NOW,
  );

it('waits while a capture without order is exactly as old as the healing period', () => {
  expect(orderless(HEAL_AFTER_MS)).toEqual([]);
});

describe('classify age boundaries', () => {
  it('reports a capture without order once it is older than the healing period', () => {
    expect(orderless(HEAL_AFTER_MS + 1)).toEqual(['capture-without-order']);
  });
});

const paymentsOfOrder = (...refunds: object[]) => orderOf({ refunds });

it('picks a refund exactly the tolerance above what Medusa is missing', () => {
  const session = sessionStateOf({ payment: paymentStateOf({ refunded_amount: 0.005 }) });

  expect(refundsToRecordOf(session, paymentsOfOrder(refunded('1.00')))).toEqual([refunded('1.00')]);
});

describe('refundsToRecordOf', () => {
  it('picks nothing when the refunds exceed what PayPal booked beyond the tolerance', () => {
    const session = sessionStateOf({ payment: paymentStateOf({ refunded_amount: 0.01 }) });

    expect(refundsToRecordOf(session, paymentsOfOrder(refunded('1.00')))).toEqual([]);
  });

  it('picks nothing without Medusa payment', () => {
    expect(refundsToRecordOf(sessionStateOf({ payment: null }), paymentsOfOrder(refunded('1.00')))).toEqual([]);
  });

  it('picks nothing for an order without purchase units', () => {
    expect(refundsToRecordOf(sessionStateOf(), withoutPurchaseUnits)).toEqual([]);
  });

  it('picks nothing for an empty list of purchase units', () => {
    expect(refundsToRecordOf(sessionStateOf(), orderOf(undefined, []))).toEqual([]);
  });

  it('picks nothing for a purchase unit without payments', () => {
    expect(refundsToRecordOf(sessionStateOf(), orderOf(undefined, [{}]))).toEqual([]);
  });

  it('picks a completed refund without amount', () => {
    const { amount: _amount, ...noAmount } = refunded('1.00');

    expect(refundsToRecordOf(sessionStateOf(), paymentsOfOrder(noAmount))).toEqual([noAmount]);
  });
});

const refundWith = (status: string) => dashboardRefund(status, '10.00');

describe('classify refunds booked in Medusa', () => {
  const booked = sessionStateOf({ payment: paymentStateOf({ refunded_amount: 10 }) });
  const capture = paypalCaptureOf('PARTIALLY_REFUNDED', '10.00');

  it('reports a Medusa refund that failed at PayPal', () => {
    const order = orderOf({ captures: [capture], refunds: [refundWith('FAILED')] });

    expect(classify(booked, order, NOW)).toContain('refund-missing-at-paypal');
  });

  it.each(['COMPLETED', 'PENDING'])('stays quiet for a %s PayPal refund', (status) => {
    const order = orderOf({ captures: [capture], refunds: [refundWith(status)] });

    expect(classify(booked, order, NOW)).not.toContain('refund-missing-at-paypal');
  });

  it('tolerates half a cent', () => {
    const order = orderOf({ captures: [capture], refunds: [refunded('9.995')] });

    expect(classify(booked, order, NOW)).not.toContain('refund-missing-at-paypal');
  });

  it.each([
    ['stays quiet about', 'for 15 minutes', 15 * MINUTE, []],
    ['reports', 'for more than 15 minutes', 15 * MINUTE + 1, ['refund-missing-at-paypal']],
  ])('%s a refund Medusa has been waiting for %s', (_verb, _name, ageMs, findings) => {
    const payment = paymentStateOf({ refunded_amount: 10, latest_pending_refund_at: agoMs(ageMs) });

    expect(classify(sessionStateOf({ payment }), orderOf({ captures: [capture] }), NOW)).toEqual(findings);
  });
});

const unpaid = (overrides = {}) => sessionStateOf({ payment: paymentStateOf({ captured_at: null }), ...overrides });
const expiresIn = (ms: number) => ({ expiration_time: new Date(NOW.getTime() + ms).toISOString() });

const authorizedAgo = (ageMs: number, extra: object = {}) =>
  orderOf({ authorizations: [authorizationAt(ageMs, 'CREATED', extra)] });

describe('classify an authorization shortly before it expires for good', () => {
  const DAY = 24 * HOUR;

  it.each([
    [27 * DAY, ['authorization-uncaptured']],
    [28 * DAY + HOUR, ['authorization-uncaptured', 'authorization-expiring']],
  ])('uses 29 days after creation without expiration_time (age %i ms)', (ageMs, expected) => {
    expect(classify(unpaid(), authorizedAgo(ageMs, { expiration_time: undefined }), NOW)).toEqual(expected);
  });

  it('prefers the expiration_time of PayPal', () => {
    expect({
      far: classify(unpaid(), authorizedAgo(28 * DAY + HOUR, expiresIn(3 * DAY)), NOW),
      near: classify(unpaid(), authorizedAgo(5 * DAY, expiresIn(23 * HOUR)), NOW),
    }).toEqual({ far: ['authorization-uncaptured'], near: ['authorization-uncaptured', 'authorization-expiring'] });
  });

  it('uses the payment link kind for a payment link', () => {
    expect(classify(unpaid({ payment_link: true }), authorizedAgo(29 * DAY), NOW)).toContain(
      'authorization-expiring-payment-link',
    );
  });

  it.each([
    ['captured', unpaid({ payment: paymentStateOf({ captured_at: agoMs(HOUR) }) })],
    ['canceled', unpaid({ payment: paymentStateOf({ captured_at: null, canceled_at: agoMs(HOUR) }) })],
    ['order canceled', unpaid({ order_canceled: true })],
  ])('stays quiet for a %s payment', (_name, session) => {
    expect(classify(session, authorizedAgo(28 * DAY + HOUR), NOW)).not.toContain('authorization-expiring');
  });
});
