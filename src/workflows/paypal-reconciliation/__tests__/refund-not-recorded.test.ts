import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PAYPAL_ALERT_EVENT } from '../../../providers/paypal/client';
import {
  ENV,
  HOURS_AGO,
  NOW,
  capture,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
  withCapturedOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';
import type { PayPalRefund } from '../lib/types';

const refundAt = (id: string, value: string, status = 'COMPLETED') => ({
  id,
  status,
  amount: { currency_code: 'EUR', value },
});

// capturedInMedusa below a PayPal refund: Medusa refuses to record it (refund-payment.js, more than the captured amount)
function reconcileRefunds(refunds: PayPalRefund[], booked: object[] = [], capturedInMedusa = 10) {
  const captures = [{ id: 'capt_1', created_at: HOURS_AGO(4).toISOString(), amount: capturedInMedusa }];
  const payment = paymentRow({ captured_at: HOURS_AGO(4).toISOString(), captures, refunds: booked });
  const world = setup([sessionRow({ payment, ...withCapturedOrder })], {
    ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '10.00')], refunds }),
  });
  vi.stubGlobal('fetch', world.fetchStub);
  return { ...world, recorded: () => payment['refunds'] };
}

async function alertKindsAfterReconciling(refunds: PayPalRefund[], booked: object[] = [], capturedInMedusa = 10) {
  const { container, events } = reconcileRefunds(refunds, booked, capturedInMedusa);
  await reconcilePayPalPayments(container, ENV);
  return events.filter(({ name }) => name === PAYPAL_ALERT_EVENT).map(({ data }) => data);
}

async function refundsAfterReconciling(refunds: PayPalRefund[]) {
  const { container, recorded } = reconcileRefunds(refunds);
  await reconcilePayPalPayments(container, ENV);
  return recorded();
}

describe('refund-not-recorded alert', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stays quiet when recording closes the whole difference', async () => {
    expect(await alertKindsAfterReconciling([refundAt('R1', '2.00')])).toEqual([]);
  });

  it('records a refund under a key carrying its PayPal amount', async () => {
    expect(await refundsAfterReconciling([refundAt('R1', '2.00')])).toMatchObject([
      { idempotency_key: 'paypal-refund:R1:2.00', amount: 2, note: 'PayPal refund R1 recorded from PayPal' },
    ]);
  });

  it('does not fail on a refund PayPal answered without an amount', async () => {
    const recorded = await refundsAfterReconciling([
      { id: 'R1', status: 'COMPLETED' },
      refundAt('R2', '1.00', 'PENDING'),
    ]);

    const idempotencyKey: unknown = expect.stringMatching(/^paypal-refund:R1/);
    expect(recorded).toMatchObject([{ idempotency_key: idempotencyKey, amount: 0 }]);
  });

  it('alerts with the refund amount still unrecorded', async () => {
    const ids: unknown = expect.objectContaining({ session_id: 'payses_1', payment_id: 'pay_1', capture_id: 'CAP1' });
    expect(await alertKindsAfterReconciling([refundAt('R1', '2.00'), refundAt('R2', '1.00', 'PENDING')])).toEqual([
      {
        kind: 'refund-not-recorded',
        reference: 'payses_1',
        ids,
        amount: { currency_code: 'EUR', value: '1.00' },
      },
    ]);
  });

  it('alerts with the excess instead of recording a refund that replaces a booked refund failed at PayPal', async () => {
    const failed = { ...refundAt('R1', '3.00', 'FAILED'), custom_id: 'medusa-refund.refund_0' };
    const booked = [{ amount: 3, idempotency_key: 'refund_0' }];
    const { container, events, recorded } = reconcileRefunds([failed, refundAt('R2', '4.00')], booked);

    await reconcilePayPalPayments(container, ENV);

    const alerts = events.filter(({ name }) => name === PAYPAL_ALERT_EVENT).map(({ data }) => data);
    expect({ recorded: recorded(), alerts }).toMatchObject({
      recorded: booked,
      alerts: [{ kind: 'refund-not-recorded', amount: { currency_code: 'EUR', value: '1.00' } }],
    });
  });

  it('alerts when recording fails', async () => {
    expect(await alertKindsAfterReconciling([refundAt('R1', '2.00')], [], 1)).toMatchObject([
      { kind: 'refund-not-recorded', amount: { value: '2.00' } },
    ]);
  });

  it('logs the message of a workflow error Medusa rethrows as a plain object', async () => {
    const { container, logs } = reconcileRefunds([refundAt('R1', '2.00')], [], 1);

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((entry) => entry.includes('could not record'))).toEqual([
      'warn [paypal] reconciliation could not record PayPal refund R1 on payment pay_1: You are not allowed to refund more than the captured amount',
    ]);
  });
});
