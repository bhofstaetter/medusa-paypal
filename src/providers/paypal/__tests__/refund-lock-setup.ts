import { createService, payPalRefund, sessionData } from '../_testing';

export const replacement = (value: string) => payPalRefund({ id: 'REF2', amount: { currency_code: 'EUR', value } });

export const recordExcess = (data: Record<string, unknown>, refundId: string, amount: number) =>
  createService().service.refundPayment({ amount, data, context: { idempotency_key: `paypal-refund:${refundId}` } });

export const captured = sessionData({ capture_id: 'CAP1' });
export const refundRoute = {
  'POST /v2/payments/captures/CAP1/refund': { status: 201, body: { id: 'REF1', status: 'COMPLETED' } },
};
export const refund = (data = captured) =>
  createService().service.refundPayment({ amount: 3, data, context: { idempotency_key: 'refund_1' } });
