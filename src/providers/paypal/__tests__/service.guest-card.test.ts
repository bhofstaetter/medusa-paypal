import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal, sessionData } from '../_testing';
import { type Breakdown, breakdownOf, recordedBody, recordedReply } from './recorded';

type GuestOrder = {
  payment_source: Record<string, unknown>;
  purchase_units: { payments: { captures: { seller_receivable_breakdown: Breakdown }[] } }[];
};
type GuestRefund = { id: string; seller_payable_breakdown: Breakdown };

const guestReply = (step: string) => recordedReply('guest-card', step);
const capturedOrder = recordedBody<GuestOrder>('guest-card', 'capture order');
const chosenCard = sessionData({ intent: 'CAPTURE', status: 'PAYER_ACTION_REQUIRED', funding_source: 'card' });
const paidByCard = {
  ...chosenCard,
  status: 'COMPLETED',
  capture_id: 'CAP1',
  seller_receivable_breakdown: capturedOrder.purchase_units[0]?.payments.captures[0]?.seller_receivable_breakdown,
};

afterEach(() => vi.unstubAllGlobals());

describe('a card payment of a guest without PayPal account', () => {
  it('is stored as paid by card with its fees although PayPal reports the wallet as payment source', async () => {
    mockPayPal({
      'GET /v2/checkout/orders/ORDER1': guestReply('get order approved'),
      'POST /v2/checkout/orders/ORDER1/capture': guestReply('capture order'),
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: chosenCard });

    expect(Object.keys(capturedOrder.payment_source)).toEqual(['paypal']);
    expect(result).toEqual({ status: 'captured', data: paidByCard });
  });

  it('stays a card payment with its capture fees after a partial refund', async () => {
    mockPayPal({
      'GET /v2/checkout/orders/ORDER1': guestReply('get order captured'),
      'POST /v2/payments/captures/CAP1/refund': guestReply('refund'),
    });
    const { service } = createService();
    const refund = recordedBody<GuestRefund>('guest-card', 'refund');
    const { total_refunded_amount: _cumulative, ...refundFees } = breakdownOf(refund);

    const result = await service.refundPayment({
      amount: 3,
      data: paidByCard,
      context: { idempotency_key: 'ref_1' },
    });

    expect(result.data).toEqual({
      ...paidByCard,
      paypal_refund_ids: [refund.id],
      seller_payable_breakdowns: { [refund.id]: refundFees },
    });
  });
});
