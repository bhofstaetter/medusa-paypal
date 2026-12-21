import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  capturedPayments,
  convertedReceivableBreakdown,
  createService,
  feeCapture,
  mockPayPal,
  order,
  receivableBreakdown,
  sessionData,
  stringContaining,
} from '../_testing';
import { recordedBody, recordedReply } from './recorded';
import { captureOf, captureWithoutBreakdown } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });
const withAuthorization = (status: string) =>
  order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 0, status)] });
const captureReply = { body: recordedBody('authorize-capture-refund', 'capture') };
const capturedData = {
  ...authorized,
  capture_id: 'CAP1',
  status: 'COMPLETED',
  seller_receivable_breakdown: receivableBreakdown,
};

describe('capturePayment', () => {
  it('captures the full authorization and stores the capture id', async () => {
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': captureReply,
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toEqual(capturedData);
    expect(JSON.parse(calls[1]?.body ?? '')).toEqual({ final_capture: true });
    expect(calls[1]?.headers['paypal-request-id']).toBe('payses_1-capture-AUTH1');
  });

  it('keeps the funding source the buyer clicked in the captured payment data', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': captureReply,
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: { ...authorized, funding_source: 'sepa' } });

    expect(result.data).toEqual({ ...capturedData, funding_source: 'sepa' });
  });

  it('captures at PayPal even when the data carries a forged capture id', async () => {
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': captureReply,
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: { ...authorized, capture_id: 'FORGED', extra: 1 } });

    expect(result.data).toEqual(capturedData);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain(
      'POST /v2/payments/authorizations/AUTH1/capture',
    );
  });

  it.each([
    ['PENDING', 'still pending at PayPal'],
    ['DECLINED', 'declined'],
  ])('refuses a %s capture from the capture request', async (status, message) => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': { body: captureOf(status) },
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining(message),
    });
  });

  it('refuses an existing pending capture', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [captureOf('PENDING')] })));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toThrow('PAYMENT.CAPTURE.COMPLETED webhook');
  });

  it('adopts a capture made in the PayPal dashboard', async () => {
    const calls = mockPayPal(getOrder(order('COMPLETED', capturedPayments)));
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ capture_id: 'CAP1' });
    expect(calls).toHaveLength(1);
  });

  it('stores the fees of the new capture unchanged', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': { body: feeCapture(convertedReceivableBreakdown) },
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toEqual({
      ...authorized,
      capture_id: 'CAP1',
      status: 'COMPLETED',
      seller_receivable_breakdown: convertedReceivableBreakdown,
    });
  });

  it('stores the fees of a capture that already exists at PayPal', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [feeCapture()] })));
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ seller_receivable_breakdown: receivableBreakdown });
  });

  it('leaves the fees out when PayPal sends no breakdown', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [captureWithoutBreakdown()] })));
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).not.toHaveProperty('seller_receivable_breakdown');
  });

  it('keeps only the well-formed fields of a stored breakdown', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [captureWithoutBreakdown()] })));
    const { service } = createService();
    const stored = {
      gross_amount: receivableBreakdown.gross_amount,
      paypal_fee: { currency_code: 'EUR' },
      net_amount: 9.8,
      exchange_rate: { source_currency: 'EUR', value: '1.08' },
      receivable_amount: ['EUR'],
      platform_fees: [],
    };

    const result = await service.capturePayment({ data: { ...authorized, seller_receivable_breakdown: stored } });

    expect(result.data?.['seller_receivable_breakdown']).toEqual({ gross_amount: receivableBreakdown.gross_amount });
  });

  it('keeps the stored fees and drops a stored breakdown that is no object', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [captureWithoutBreakdown()] })));
    const { service } = createService();

    const kept = await service.capturePayment({
      data: { ...authorized, seller_receivable_breakdown: receivableBreakdown },
    });
    const dropped = await service.capturePayment({ data: { ...authorized, seller_receivable_breakdown: 'x' } });
    const droppedList = await service.capturePayment({ data: { ...authorized, seller_receivable_breakdown: [1] } });
    const droppedNull = await service.capturePayment({ data: { ...authorized, seller_receivable_breakdown: null } });

    expect(
      [kept.data, dropped.data, droppedList.data, droppedNull.data].map(
        (data) => data?.['seller_receivable_breakdown'],
      ),
    ).toEqual([receivableBreakdown, undefined, undefined, undefined]);
  });

  it('explains an expired authorization', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': recordedReply('authorize-capture-refund', 'capture expired'),
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining('expired or voided, the payment can no longer be captured; for a checkout order'),
    });
  });

  it('requires a capturable authorization', async () => {
    mockPayPal(getOrder(order('APPROVED')));
    const { service } = createService();

    await expect(service.capturePayment({ data: sessionData() })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining('no capturable authorization'),
    });
  });

  const PREFIX = 'PayPal order ORDER1 has no capturable authorization: ';
  const STEP =
    'the payment can no longer be captured; for a checkout order cancel the order and let the customer order again, for a payment link do not cancel the order (that also refunds the paid main payment), abandon the link payment in the payment link widget on the order and create a new payment link (if that action is missing or refuses, e.g. after a failed or pending capture, check the payment in PayPal and settle it there; do not cancel the order)';
  const LOST_ALARM =
    '; the hourly reconciliation reports it as authorization-lost-at-paypal, for a payment link as authorization-lost-at-paypal-payment-link';

  it.each([
    [
      'a voided authorization',
      withAuthorization('VOIDED'),
      `${PREFIX}authorization AUTH1 was voided at PayPal, ${STEP}${LOST_ALARM}`,
    ],
    [
      'a denied authorization',
      withAuthorization('DENIED'),
      `${PREFIX}authorization AUTH1 was denied by PayPal, ${STEP}${LOST_ALARM}`,
    ],
    [
      'another status',
      withAuthorization('CAPTURED'),
      `${PREFIX}authorization AUTH1 has status CAPTURED at PayPal, ${STEP}`,
    ],
    ['no authorization', order('APPROVED'), `${PREFIX}PayPal lists no authorization, ${STEP}`],
    [
      'a pending authorization',
      withAuthorization('PENDING'),
      `${PREFIX}authorization AUTH1 is still PENDING at PayPal while PayPal reviews it; capture again once PayPal has approved it`,
    ],
  ])('names the reason and the next step for %s', async (_name, paypalOrder, message) => {
    mockPayPal(getOrder(paypalOrder));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message,
    });
  });
});
