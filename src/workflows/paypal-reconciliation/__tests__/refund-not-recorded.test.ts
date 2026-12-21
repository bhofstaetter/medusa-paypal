import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ENV, HOURS_AGO, NOW, capture, paymentRow, paypalOrder, sessionRow, setup, withOrder } from '../_testing';
import { reconcilePayPalPayments } from '../index';
import type { PayPalRefund } from '../lib/types';

const recording = vi.hoisted(() => ({ run: (_args?: unknown): Promise<unknown> => Promise.resolve({}) }));

vi.mock('@medusajs/medusa/core-flows', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refundPaymentWorkflow: () => ({ run: (args: unknown) => recording.run(args) }),
}));

const refundAt = (id: string, value: string, status = 'COMPLETED') => ({
  id,
  status,
  amount: { currency_code: 'EUR', value },
});

async function alertKindsAfterReconciling(refunds: PayPalRefund[], booked: object[] = []) {
  const payment = paymentRow({ captured_at: HOURS_AGO(4).toISOString(), refunds: booked });
  const row = sessionRow({ payment, ...withOrder });
  const { container, events, fetchStub } = setup([row], {
    ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '10.00')], refunds }),
  });
  vi.stubGlobal('fetch', fetchStub);
  await reconcilePayPalPayments(container, ENV);
  return events.map(({ data }) => data);
}

describe('refund-not-recorded alert', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    recording.run = () => Promise.resolve({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stays quiet when recording closes the whole difference', async () => {
    expect(await alertKindsAfterReconciling([refundAt('R1', '2.00')])).toEqual([]);
  });

  it('records a refund under a key carrying its PayPal amount', async () => {
    const inputs: unknown[] = [];
    recording.run = (args) => {
      inputs.push(args);
      return Promise.resolve({});
    };

    await alertKindsAfterReconciling([refundAt('R1', '2.00')]);

    expect(inputs).toMatchObject([
      { input: { idempotency_key: 'paypal-refund:R1:2.00', amount: 2, note: 'PayPal refund R1 recorded from PayPal' } },
    ]);
  });

  it('does not fail on a refund PayPal answered without an amount', async () => {
    const inputs: unknown[] = [];
    recording.run = (args) => {
      inputs.push(args);
      return Promise.resolve({});
    };

    await alertKindsAfterReconciling([{ id: 'R1', status: 'COMPLETED' }, refundAt('R2', '1.00', 'PENDING')]);

    const idempotencyKey: unknown = expect.stringMatching(/^paypal-refund:R1/);
    expect(inputs).toMatchObject([{ input: { idempotency_key: idempotencyKey, amount: 0 } }]);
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
    let attempts = 0;
    recording.run = () => {
      attempts += 1;
      return Promise.resolve({});
    };
    const failed = { ...refundAt('R1', '3.00', 'FAILED'), custom_id: 'medusa-refund.refund_0' };

    const alerts = await alertKindsAfterReconciling(
      [failed, refundAt('R2', '4.00')],
      [{ amount: 3, idempotency_key: 'refund_0' }],
    );

    expect({ attempts, alerts }).toMatchObject({
      attempts: 0,
      alerts: [{ kind: 'refund-not-recorded', amount: { currency_code: 'EUR', value: '1.00' } }],
    });
  });

  it('alerts when recording fails', async () => {
    recording.run = () => Promise.reject(new MedusaError(MedusaError.Types.NOT_ALLOWED, 'refund rejected'));

    expect(await alertKindsAfterReconciling([refundAt('R1', '2.00')])).toMatchObject([
      { kind: 'refund-not-recorded', amount: { value: '2.00' } },
    ]);
  });

  it('logs the message of a workflow error Medusa rethrows as a plain object', async () => {
    recording.run = vi
      .fn<typeof recording.run>()
      .mockRejectedValue({ message: 'Order with id order_1 has been canceled.', type: 'invalid_data' });
    const payment = paymentRow({ captured_at: HOURS_AGO(4).toISOString() });
    const { container, logs, fetchStub } = setup([sessionRow({ payment, ...withOrder })], {
      ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '10.00')], refunds: [refundAt('R1', '2.00')] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((entry) => entry.includes('could not record'))).toEqual([
      'warn [paypal] reconciliation could not record PayPal refund R1 on payment pay_1: Order with id order_1 has been canceled.',
    ]);
  });
});
