import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ENV, HOURS_AGO, NOW, capture, paymentRow, paypalOrder, sessionRow, setup, withOrder } from '../_testing';
import { reconcilePayPalPayments } from '../index';
import type { PayPalRefund } from '../lib/types';

const completed = (id: string, value: string, extra: object = {}) => ({
  id,
  status: 'COMPLETED',
  amount: { currency_code: 'EUR', value },
  ...extra,
});
const captured = { captured_at: HOURS_AGO(4).toISOString() };

async function attemptedRefundIds(row: Record<string, unknown>, refunds: PayPalRefund[]) {
  const { container, logs, fetchStub } = setup([row], {
    ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED')], refunds }),
  });
  vi.stubGlobal('fetch', fetchStub);
  await reconcilePayPalPayments(container, ENV);
  return logs.flatMap((entry) => entry.match(/could not record PayPal refund (\S+)/)?.[1] ?? []);
}

describe('PayPal refunds picked for recording', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('picks every completed refund Medusa does not know', async () => {
    const row = sessionRow({ payment: paymentRow(captured), ...withOrder });

    expect(await attemptedRefundIds(row, [completed('R1', '1.00'), completed('R2', '2.00')])).toEqual(['R1', 'R2']);
  });

  it('skips a refund Medusa booked under its PayPal id', async () => {
    const payment = paymentRow({
      ...captured,
      refunds: [{ amount: 1, idempotency_key: 'paypal-refund:R1' }],
    });

    expect(
      await attemptedRefundIds(sessionRow({ payment, ...withOrder }), [
        completed('R1', '1.00'),
        completed('R2', '2.00'),
      ]),
    ).toEqual(['R2']);
  });

  it.each(['medusa-refund', 'medusa-refund.refund_other'])(
    'skips a refund carrying the Medusa marker %s',
    async (customId) => {
      const payment = paymentRow({ ...captured, refunds: [{ amount: 1, idempotency_key: 'refund_1' }] });
      const refunds = [completed('R1', '1.00', { custom_id: customId }), completed('R2', '2.00')];

      expect(await attemptedRefundIds(sessionRow({ payment, ...withOrder }), refunds)).toEqual(['R2']);
    },
  );

  it('skips pending refunds', async () => {
    const row = sessionRow({ payment: paymentRow(captured), ...withOrder });

    expect(await attemptedRefundIds(row, [{ ...completed('R1', '1.00'), status: 'PENDING' }])).toEqual([]);
  });

  it('picks nothing without an order', async () => {
    const row = sessionRow({ payment: paymentRow(captured) });

    expect(await attemptedRefundIds(row, [completed('R1', '1.00')])).toEqual([]);
  });

  it('picks nothing for a payment Medusa has not captured', async () => {
    const row = sessionRow({ payment: paymentRow(), ...withOrder });

    expect(await attemptedRefundIds(row, [completed('R1', '1.00')])).toEqual([]);
  });

  it('skips a refund Medusa booked under its PayPal id with a suffix', async () => {
    const payment = paymentRow({ ...captured, refunds: [{ amount: 1, idempotency_key: 'paypal-refund:R1:2' }] });

    expect(
      await attemptedRefundIds(sessionRow({ payment, ...withOrder }), [
        completed('R1', '1.00'),
        completed('R2', '2.00'),
      ]),
    ).toEqual(['R2']);
  });

  it('picks nothing when an unmarked refund of an older Medusa booking would be counted twice', async () => {
    const payment = paymentRow({ ...captured, refunds: [{ amount: 3, idempotency_key: 'refund_old' }] });
    const refunds = [completed('R1', '3.00'), completed('R2', '2.00')];

    expect(await attemptedRefundIds(sessionRow({ payment, ...withOrder }), refunds)).toEqual([]);
  });
});
