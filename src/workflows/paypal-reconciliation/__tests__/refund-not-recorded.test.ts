import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

async function refundsAfterReconciling(refunds: PayPalRefund[]) {
  const captures = [{ id: 'capt_1', created_at: HOURS_AGO(4).toISOString(), amount: 10 }];
  const payment = paymentRow({ captured_at: HOURS_AGO(4).toISOString(), captures });
  const { container, fetchStub } = setup([sessionRow({ payment, ...withCapturedOrder })], {
    ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '10.00')], refunds }),
  });
  vi.stubGlobal('fetch', fetchStub);
  await reconcilePayPalPayments(container, ENV);
  return payment['refunds'];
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

  it('does not fail on a refund PayPal answered without an amount', async () => {
    const recorded = await refundsAfterReconciling([
      { id: 'R1', status: 'COMPLETED' },
      refundAt('R2', '1.00', 'PENDING'),
    ]);

    const idempotencyKey: unknown = expect.stringMatching(/^paypal-refund:R1/);
    expect(recorded).toMatchObject([{ idempotency_key: idempotencyKey, amount: 0 }]);
  });
});
