import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  capturedOrderRoute,
  createService,
  errorBody,
  mockPayPal,
  payableBreakdown,
  payPalRefund,
  sessionData,
} from '../_testing';
import { type Breakdown, recordedBody, recordedReply } from './recorded';
import { refundOf, refundWithoutBreakdown } from './unrecordable';

const { total_refunded_amount: _cumulative, ...storedBreakdown } = payableBreakdown;
const recordedRefundAnswer = () => recordedBody<Record<string, unknown>>('authorize-capture-refund', 'refund');
// A refund PayPal's dashboard made: the recorded refund of the given status without the Medusa marker
const dashboardRefund = (status: string) => {
  const { custom_id: _marker, ...refund } = refundOf(status);
  return refund;
};

afterEach(() => vi.unstubAllGlobals());

describe('refundPayment', () => {
  const captured = sessionData({ capture_id: 'CAP1' });
  const refundRoute = {
    ...capturedOrderRoute(),
    'POST /v2/payments/captures/CAP1/refund': { body: recordedRefundAnswer() },
  };

  it('refunds partially with distinct request ids per refund', async () => {
    const calls = mockPayPal(refundRoute);
    const { service } = createService();

    await service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: 'refund_1' } });
    await service.refundPayment({ amount: 2.5, data: captured, context: { idempotency_key: 'refund_2' } });

    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.headers['paypal-request-id'])).toEqual([
      'payses_1-refund-refund_1',
      'payses_1-refund-refund_2',
    ]);
    expect(JSON.parse(posts[1]?.body ?? '')).toEqual({
      amount: { value: '2.50', currency_code: 'EUR' },
      custom_id: 'medusa-refund.refund_2',
    });
  });

  it.each(['FAILED', 'CANCELLED'])('throws when PayPal answers with a %s refund', async (status) => {
    mockPayPal({ ...capturedOrderRoute(), 'POST /v2/payments/captures/CAP1/refund': { body: refundOf(status) } });
    const { service } = createService();

    await expect(
      service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: 'refund_1' } }),
    ).rejects.toMatchObject({ type: MedusaError.Types.NOT_ALLOWED, message: expect.stringContaining(status) });
  });

  it('accepts a PENDING refund', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { body: refundOf('PENDING') },
    });
    const { service } = createService();

    await expect(
      service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: 'refund_1' } }),
    ).resolves.toMatchObject({ data: { capture_id: 'CAP1' } });
  });

  it('requires an idempotency key', async () => {
    const calls = mockPayPal(refundRoute);
    const { service } = createService();

    await expect(service.refundPayment({ amount: 3, data: captured })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
    });
    expect(calls).toEqual([]);
  });

  it('requires the capture id without asking PayPal', async () => {
    const calls = mockPayPal(refundRoute);
    const { service } = createService();
    const { capture_id: _removed, ...withoutCapture } = captured;

    await expect(
      service.refundPayment({ amount: 3, data: withoutCapture, context: { idempotency_key: 'refund_1' } }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment data is missing "capture_id"',
    });
    expect(calls).toEqual([]);
  });

  it('never defaults the currency', async () => {
    mockPayPal(refundRoute);
    const { service } = createService();
    const { currency_code: _removed, ...withoutCurrency } = captured;

    await expect(service.refundPayment({ amount: 3, data: withoutCurrency })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
    });
  });

  it('refuses a refund above the rest at PayPal as not allowed and advises to refund at most the rest', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': recordedReply('authorize-capture-refund', 'refund too much'),
    });
    const { service } = createService();

    await expect(
      service.refundPayment({ amount: 116.01, data: captured, context: { idempotency_key: 'refund_1' } }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message:
        'PayPal refund failed: 422 REFUND_AMOUNT_EXCEEDED (debug id debug17); PayPal refunded nothing of 116.01 EUR: the amount exceeds what is left to refund on capture CAP1 at PayPal; refund at most the rest, with a new idempotency key if the request carried one',
    });
  });

  it('refuses a refund that PayPal rejects for a disputed capture as not allowed', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': {
        status: 422,
        body: errorBody('UNPROCESSABLE_ENTITY', 'TRANSACTION_DISPUTED'),
      },
    });
    const { service } = createService();

    await expect(
      service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: 'refund_1' } }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: 'PayPal refund failed: 422 TRANSACTION_DISPUTED (debug id debug1); PayPal refunded nothing of 3.00 EUR',
    });
  });
});

const fullRefundReply = (step: string) => recordedReply('full-refund', step);
type CapturedOrder = { purchase_units: { payments: { captures: { status: string; amount: { value: string } }[] } }[] };
const capturedOf = (step: string) =>
  recordedBody<CapturedOrder>('full-refund', step).purchase_units[0]?.payments.captures[0];

// The order as PayPal answered before the refund (first refund) or after it (second refund)
const refundRoute = (step: string, orderStep: string) => ({
  'GET /v2/checkout/orders/ORDER1': fullRefundReply(orderStep),
  'POST /v2/payments/captures/CAP1/refund': fullRefundReply(step),
});

describe('refundPayment of the whole captured amount', () => {
  const captured = sessionData({ capture_id: 'CAP1', status: 'CAPTURED' });
  const refundOfRecording = recordedBody<{
    id: string;
    amount: { value: string };
    seller_payable_breakdown: Breakdown;
  }>('full-refund', 'refund in full');

  it('sends the captured amount and returns the refund', async () => {
    const calls = mockPayPal(refundRoute('refund in full', 'get order captured'));
    const { service } = createService();
    const capturedValue = capturedOf('get order captured')?.amount.value ?? '';

    const result = await service.refundPayment({
      amount: Number(capturedValue),
      data: captured,
      context: { idempotency_key: 'ref_1' },
    });

    const post = calls.find((call) => call.method === 'POST');
    expect(JSON.parse(post?.body ?? '')).toEqual({
      amount: { value: capturedValue, currency_code: 'EUR' },
      custom_id: 'medusa-refund.ref_1',
    });
    expect(refundOfRecording.amount.value).toBe(capturedValue);
    const { total_refunded_amount: _total, ...stored } = refundOfRecording.seller_payable_breakdown;
    expect(result.data).toEqual({
      ...captured,
      paypal_refund_ids: [refundOfRecording.id],
      seller_payable_breakdowns: { [refundOfRecording.id]: stored },
    });
  });

  it('keeps the session captured once PayPal reports the capture REFUNDED', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': fullRefundReply('get order refunded') });
    const { service } = createService();
    expect(capturedOf('get order refunded')?.status).toBe('REFUNDED');

    await expect(service.getPaymentStatus({ data: captured })).resolves.toMatchObject({ status: 'captured' });
  });

  it('refuses a second refund of the fully refunded capture as not allowed with the issue PayPal names', async () => {
    mockPayPal(refundRoute('refund again', 'get order refunded'));
    const { service } = createService();
    const refundedData = {
      ...captured,
      paypal_refund_ids: [recordedBody<{ id: string }>('full-refund', 'refund in full').id],
    };

    await expect(
      service.refundPayment({ amount: 10.5, data: refundedData, context: { idempotency_key: 'ref_2' } }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message:
        'PayPal refund failed: 422 CAPTURE_FULLY_REFUNDED (debug id debug8); PayPal refunded nothing of 10.50 EUR',
    });
  });
});

const getRefund = (refund: unknown, ...heldAtPayPal: object[]) => ({
  ...capturedOrderRoute(...heldAtPayPal),
  'GET /v2/payments/refunds/REF1': { body: refund },
});

describe('refundPayment recording a refund made in PayPal', () => {
  const captured = sessionData({ capture_id: 'CAP1' });
  const recordKey = { idempotency_key: 'paypal-refund:REF1' };
  const record = (data = captured) => {
    const { service } = createService();
    return service.refundPayment({ amount: 3, data, context: recordKey });
  };

  it('books the PayPal refund without sending a refund request and remembers its id', async () => {
    const calls = mockPayPal(getRefund(payPalRefund()));

    const result = await record();

    expect({ result: result.data, requests: calls.map((call) => `${call.method} ${call.path}`) }).toEqual({
      result: {
        ...captured,
        paypal_refund_ids: ['REF1'],
        paypal_refund_booked_values: { REF1: '3.00' },
        seller_payable_breakdowns: { REF1: storedBreakdown },
      },
      requests: ['GET /v2/payments/refunds/REF1', 'GET /v2/checkout/orders/ORDER1'],
    });
  });

  it('keeps the ids of earlier refunds', async () => {
    mockPayPal(getRefund(payPalRefund()));

    const result = await record(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF0'] }));

    expect(result.data).toMatchObject({ paypal_refund_ids: ['REF0', 'REF1'] });
  });

  it.each([
    [
      'another capture',
      payPalRefund({ links: [{ rel: 'up', method: 'GET', href: 'https://x.test/v2/payments/captures/CAP2' }] }),
      'capture CAP1',
    ],
    ['no capture link', payPalRefund({ links: [] }), 'capture CAP1'],
    ['a different amount', payPalRefund({ amount: { currency_code: 'EUR', value: '2.00' } }), 'differs'],
    ['a different currency', payPalRefund({ amount: { currency_code: 'USD', value: '3.00' } }), 'differs'],
    ['status PENDING', dashboardRefund('PENDING'), 'PENDING'],
    ['status FAILED', dashboardRefund('FAILED'), 'FAILED'],
  ])('refuses a refund with %s and sends no refund request', async (_name, refund, message) => {
    const calls = mockPayPal(getRefund(refund));

    await expect(record()).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: expect.stringContaining(message),
    });
    expect(calls.map((call) => call.method)).toEqual(['GET', 'GET']);
  });

  const selfLink = { rel: 'self', method: 'GET', href: 'https://x.test/v2/payments/captures/CAP1' };

  it.each([
    ['only a self link to the capture', { links: [selfLink] }, 'it does not belong to capture CAP1'],
    ['no links', { links: undefined }, 'it does not belong to capture CAP1'],
    ['no status', { status: undefined }, 'its status is unknown, only COMPLETED refunds are recorded'],
    ['no amount', { amount: undefined }, 'amount undefined undefined differs from the request'],
    ['another value', { amount: { currency_code: 'EUR', value: '2.00' } }, 'amount 2.00 EUR differs from the request'],
  ])('names the reason when it refuses a refund with %s', async (_name, overrides, reason) => {
    mockPayPal(getRefund(payPalRefund(overrides)));

    await expect(record()).rejects.toThrow(`PayPal refund REF1 cannot be recorded in Medusa: ${reason}`);
  });

  it('ignores entries of the recorded refund ids that are no ids', async () => {
    mockPayPal(getRefund(payPalRefund()));

    const result = await record(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF0', 2, null] }));

    expect(result.data).toMatchObject({ paypal_refund_ids: ['REF0', 'REF1'] });
  });

  it.each(['REF0', { 0: 'REF0' }])('ignores recorded refund ids that are no list (%j)', async (ids) => {
    mockPayPal(getRefund(payPalRefund()));

    const result = await record(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ids }));

    expect(result.data).toMatchObject({ paypal_refund_ids: ['REF1'] });
  });

  it('sends a refund request for a key that carries no PayPal refund id', async () => {
    const calls = mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { body: { ...recordedRefundAnswer(), id: 'REF9' } },
    });
    const { service } = createService();

    const result = await service.refundPayment({
      amount: 3,
      data: captured,
      context: { idempotency_key: 'paypal-refund:' },
    });

    expect({ methods: calls.map((call) => call.method), data: result.data }).toEqual({
      methods: ['GET', 'POST'],
      data: { ...captured, paypal_refund_ids: ['REF9'], seller_payable_breakdowns: { REF9: storedBreakdown } },
    });
  });

  it('names the PayPal operation when the refund cannot be read', async () => {
    mockPayPal({ 'GET /v2/payments/refunds/REF1': recordedReply('order-created', 'get order unknown') });

    await expect(record()).rejects.toThrow('PayPal get refund failed: 404');
  });

  it.each([
    ['', payPalRefund()],
    [' even with the Medusa marker', payPalRefund({ custom_id: 'medusa-refund' })],
  ])('refuses a refund the payment data already lists%s', async (_name, refund) => {
    mockPayPal(getRefund(refund));

    await expect(record(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF1'] }))).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: expect.stringContaining('already booked'),
    });
  });

  it('books a refund Medusa sent but never stored, recognised by the Medusa marker', async () => {
    mockPayPal(getRefund(payPalRefund({ custom_id: 'medusa-refund' })));

    const result = await record(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF2'] }));

    expect(result.data).toMatchObject({ paypal_refund_ids: ['REF2', 'REF1'] });
  });
});

describe('refund fees', () => {
  const captured = sessionData({ capture_id: 'CAP1' });
  const create = { amount: 3, data: captured, context: { idempotency_key: 'refund_1' } };

  it('stores the breakdown of a Medusa refund under the refund id', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': {
        body: { ...recordedRefundAnswer(), id: 'REF7' },
      },
    });
    const { service } = createService();

    const result = await service.refundPayment(create);

    expect(result.data).toEqual({
      ...captured,
      paypal_refund_ids: ['REF7'],
      seller_payable_breakdowns: { REF7: storedBreakdown },
    });
  });

  const cumulativeBreakdown = {
    ...payableBreakdown,
    total_refunded_amount: { currency_code: 'EUR', value: '40.00' },
  };

  it('does not store total_refunded_amount, which PayPal reports cumulatively at query time', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': {
        body: {
          ...recordedRefundAnswer(),
          id: 'REF7',
          seller_payable_breakdown: cumulativeBreakdown,
        },
      },
    });
    const { service } = createService();

    const result = await service.refundPayment(create);

    expect(result.data?.['seller_payable_breakdowns']).toEqual({ REF7: storedBreakdown });
  });

  it('stores the breakdown of a refund made in PayPal and keeps the earlier ones', async () => {
    mockPayPal(getRefund(payPalRefund()));
    const { service } = createService();
    const earlier = { REF0: { gross_amount: { currency_code: 'EUR', value: '1.00' } } };

    const result = await service.refundPayment({
      amount: 3,
      data: { ...captured, paypal_refund_ids: ['REF0'], seller_payable_breakdowns: earlier },
      context: { idempotency_key: 'paypal-refund:REF1' },
    });

    expect(result.data).toMatchObject({
      paypal_refund_ids: ['REF0', 'REF1'],
      seller_payable_breakdowns: { ...earlier, REF1: storedBreakdown },
    });
  });

  it('keeps the breakdowns of earlier refunds when PayPal sends none for this one', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { body: { ...refundWithoutBreakdown(), id: 'REF7' } },
    });
    const { service } = createService();

    const result = await service.refundPayment({
      ...create,
      data: { ...captured, seller_payable_breakdowns: { REF0: payableBreakdown, REF9: 'x', REF8: {} } },
    });

    expect(result.data?.['seller_payable_breakdowns']).toEqual({ REF0: storedBreakdown });
  });

  it('ignores a stored breakdown list that is no object', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { body: { ...refundWithoutBreakdown(), id: 'REF7' } },
    });
    const { service } = createService();

    const result = await service.refundPayment({ ...create, data: { ...captured, seller_payable_breakdowns: [1] } });

    expect(result.data).not.toHaveProperty('seller_payable_breakdowns');
  });
});

describe('refundPayment of a Medusa refund', () => {
  it('stores the PayPal refund id', async () => {
    mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { body: { ...recordedRefundAnswer(), id: 'REF7' } },
    });
    const { service } = createService();

    const result = await service.refundPayment({
      amount: 3,
      data: sessionData({ capture_id: 'CAP1' }),
      context: { idempotency_key: 'refund_1' },
    });

    expect(result.data).toMatchObject({ paypal_refund_ids: ['REF7'] });
  });
});
