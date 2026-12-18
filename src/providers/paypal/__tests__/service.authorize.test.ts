import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizedPayments,
  capturedPayments,
  convertedReceivableBreakdown,
  createService,
  errorBody,
  feeCapture,
  mockPayPal,
  order,
  receivableBreakdown,
  sessionData,
} from '../_testing';
import { recordedReply } from './recorded';
import { captureOf, captureWithoutBreakdown, authorizationOf } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });

// The sandbox refuses with INSTRUMENT_DECLINED on request; the other issues come from PayPal's risk and limit rules
function refused(action: string, issue: string) {
  if (issue !== 'INSTRUMENT_DECLINED') {
    return { status: 422, body: errorBody('UNPROCESSABLE_ENTITY', issue) };
  }
  return action === 'capture'
    ? recordedReply('capture-order', 'capture order declined')
    : recordedReply('order-created', 'authorize declined');
}
const refusal = (action: string, issue: string) => ({
  [`POST /v2/checkout/orders/ORDER1/${action}`]: refused(action, issue),
});
// PayPal leaves the fees out of a capture that is not settled
// The approved order with its first purchase unit changed
const [approvedUnit] = order('APPROVED').purchase_units;
const approvedWith = (unit: object) => ({ ...order('APPROVED'), purchase_units: [{ ...approvedUnit, ...unit }] });
const orderReadings = (first: { status?: number; body: unknown }, ...later: { status?: number; body: unknown }[]) => {
  const readings = [first, ...later];
  let reading = 0;
  return {
    'GET /v2/checkout/orders/ORDER1': () => readings[Math.min(reading++, readings.length - 1)] ?? first,
  };
};

describe('authorizePayment', () => {
  it('authorizes an approved order and stores the authorization id', async () => {
    const calls = mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData() });

    expect(result).toEqual({
      status: 'authorized',
      data: sessionData({ status: 'COMPLETED', authorization_id: 'AUTH1' }),
    });
    expect(calls[1]?.headers['paypal-request-id']).toBe('payses_1-authorize');
  });

  it('keeps the funding source the buyer clicked in the payment data', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ funding_source: 'card' }) });

    expect(result.data).toEqual(
      sessionData({ status: 'COMPLETED', authorization_id: 'AUTH1', funding_source: 'card' }),
    );
  });

  it.each([
    ['authorize', 'AUTHORIZE', order('COMPLETED', authorizedPayments)],
    ['capture', 'CAPTURE', order('COMPLETED', capturedPayments)],
  ])('marks the session before the %s call, so a lost answer stays visible', async (action, intent, body) => {
    let writesBeforeCharge: unknown[] = [];
    mockPayPal({
      ...getOrder(order('APPROVED')),
      [`POST /v2/checkout/orders/ORDER1/${action}`]: () => {
        writesBeforeCharge = [...sessionWrites];
        return { body };
      },
    });
    const { service, sessionWrites } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent }) });

    expect(writesBeforeCharge).toEqual([
      { id: 'payses_1', data: sessionData({ intent, payment_requested_at: expect.any(String) }) },
    ]);
    expect(sessionWrites).toEqual(writesBeforeCharge);
    expect(result.status).toBe(action === 'capture' ? 'captured' : 'authorized');
  });

  it('does not charge when the session cannot be marked', async () => {
    const calls = mockPayPal(getOrder(order('APPROVED')));
    const { service } = createService({ failingSessionWrite: true });

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toThrow('database down');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it.each([
    ['not approved', order('CREATED')],
    ['already paid', order('COMPLETED', authorizedPayments)],
  ])('marks nothing when the order is %s', async (_name, body) => {
    mockPayPal(getOrder(body));
    const { service, sessionWrites } = createService();

    await service.authorizePayment({ data: sessionData() });

    expect(sessionWrites).toEqual([]);
  });

  it('requires the PayPal order id without asking PayPal', async () => {
    const calls = mockPayPal(getOrder(order('APPROVED')));
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData({ paypal_order_id: null }) })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment data is missing "paypal_order_id"',
    });
    expect(calls).toEqual([]);
  });

  it('stays pending while the buyer has not approved', async () => {
    const calls = mockPayPal(getOrder(order('CREATED')));
    const { service } = createService();

    expect(await service.authorizePayment({ data: sessionData() })).toEqual({ status: 'pending', data: sessionData() });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['amount', { amount: { currency_code: 'EUR', value: '1.00' } }],
    ['currency', { amount: { currency_code: 'USD', value: '10.50' } }],
    ['custom_id', { custom_id: 'other' }],
  ])('refuses an order with a different %s', async (_field, override) => {
    const calls = mockPayPal(getOrder(approvedWith(override)));
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toThrow('does not match');
    expect(calls).toHaveLength(1);
  });

  it('returns the existing authorization without charging again', async () => {
    const calls = mockPayPal(getOrder(order('COMPLETED', authorizedPayments)));
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData() });

    expect(result.status).toBe('authorized');
    expect(result.data).toMatchObject({ authorization_id: 'AUTH1' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['an authorization', authorizedPayments],
    ['a capture', capturedPayments],
  ])('refuses a foreign order that already holds %s', async (_name, payments) => {
    const completed = order('COMPLETED', payments);
    const foreign = {
      ...completed,
      purchase_units: [
        { ...completed.purchase_units[0], custom_id: 'other', amount: { currency_code: 'EUR', value: '99.00' } },
      ],
    };
    mockPayPal(getOrder(foreign));
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
    });
  });

  it('captures in the same call with auto_capture', async () => {
    const calls = mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/capture': { body: order('COMPLETED', capturedPayments) },
    });
    const { service } = createService({ auto_capture: true });

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result).toEqual({
      status: 'captured',
      data: sessionData({
        intent: 'CAPTURE',
        status: 'COMPLETED',
        capture_id: 'CAP1',
        seller_receivable_breakdown: receivableBreakdown,
      }),
    });
    expect(calls[1]?.headers['paypal-request-id']).toBe('payses_1-capture-order');
  });

  it('does not carry foreign keys into the authorized data', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
    });
    const { service } = createService();

    const result = await service.authorizePayment({
      data: sessionData({ capture_id: 'FORGED', authorization_id: 'FORGED', extra: 1 }),
    });

    expect(result.data).toEqual(sessionData({ status: 'COMPLETED', authorization_id: 'AUTH1' }));
  });

  it('keeps a pending capture pending without storing its id', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/capture': {
        body: order('COMPLETED', { captures: [captureOf('PENDING')] }),
      },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result.status).toBe('pending');
    expect(result.data).toMatchObject({ capture_id: null });
  });

  it('reports a declined capture as error status instead of placing an unpaid order', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/capture': {
        body: order('COMPLETED', { captures: [captureOf('DECLINED')] }),
      },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result.status).toBe('error');
  });

  it('does not report a voided authorization as authorized', async () => {
    mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorizationOf('VOIDED')] })));
    const { service } = createService();

    expect((await service.authorizePayment({ data: sessionData() })).status).toBe('canceled');
  });

  it('reports a declined instrument as error status', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': recordedReply('order-created', 'authorize declined'),
    });
    const { service } = createService();

    expect(await service.authorizePayment({ data: sessionData() })).toEqual({
      status: 'error',
      data: sessionData({ status: 'DECLINED' }),
    });
  });

  it.each([
    ['AUTHORIZE', 'authorize', 'PAYMENT_DENIED'],
    ['AUTHORIZE', 'authorize', 'PAYER_ACTION_REQUIRED'],
    ['CAPTURE', 'capture', 'PAYER_ACTION_REQUIRED'],
    ['CAPTURE', 'capture', 'PAYMENT_DENIED'],
  ])('reports intent %s refused by %s with %s as error status', async (intent, action, issue) => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      ...refusal(action, issue),
    });
    const { service } = createService();

    expect(await service.authorizePayment({ data: sessionData({ intent }) })).toEqual({
      status: 'error',
      data: sessionData({ intent, status: 'DECLINED' }),
    });
  });

  describe('after a 422 on the charge', () => {
    const approved = { body: order('APPROVED') };

    it.each([
      ['AUTHORIZE', 'authorize', 'TRANSACTION_LIMIT_EXCEEDED'],
      ['AUTHORIZE', 'authorize', 'INSTRUMENT_DECLINED'],
      ['AUTHORIZE', 'authorize', 'ORDER_ALREADY_CAPTURED'],
      ['CAPTURE', 'capture', 'TRANSACTION_LIMIT_EXCEEDED'],
      ['CAPTURE', 'capture', 'INSTRUMENT_DECLINED'],
      ['CAPTURE', 'capture', 'ORDER_ALREADY_CAPTURED'],
    ])(
      'reports intent %s refused by %s with %s as error status when the order shows no payment',
      async (intent, action, issue) => {
        const calls = mockPayPal({ ...orderReadings(approved), ...refusal(action, issue) });
        const { service } = createService();

        const result = await service.authorizePayment({ data: sessionData({ intent }) });

        expect(result).toEqual({ status: 'error', data: sessionData({ intent, status: 'DECLINED' }) });
        expect(calls.filter(({ method }) => method === 'GET')).toHaveLength(2);
      },
    );

    it('returns the capture PayPal shows after a 422', async () => {
      mockPayPal({
        ...orderReadings(approved, { body: order('COMPLETED', capturedPayments) }),
        ...refusal('capture', 'ORDER_ALREADY_CAPTURED'),
      });
      const { service } = createService();

      const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

      expect(result).toEqual({
        status: 'captured',
        data: sessionData({
          intent: 'CAPTURE',
          status: 'COMPLETED',
          capture_id: 'CAP1',
          seller_receivable_breakdown: receivableBreakdown,
        }),
      });
    });

    it('returns the authorization PayPal shows after a 422', async () => {
      mockPayPal({
        ...orderReadings(approved, { body: order('COMPLETED', authorizedPayments) }),
        ...refusal('authorize', 'ORDER_ALREADY_AUTHORIZED'),
      });
      const { service } = createService();

      const result = await service.authorizePayment({ data: sessionData() });

      expect(result).toEqual({
        status: 'authorized',
        data: sessionData({ status: 'COMPLETED', authorization_id: 'AUTH1' }),
      });
    });

    it('returns pending for a PENDING capture PayPal shows after a 422', async () => {
      mockPayPal({
        ...orderReadings(approved, {
          body: order('COMPLETED', { captures: [captureOf('PENDING')] }),
        }),
        ...refusal('capture', 'ORDER_ALREADY_CAPTURED'),
      });
      const { service } = createService();

      const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

      expect(result.status).toBe('pending');
    });

    it('keeps the PayPal error when the order is COMPLETED without payments after a 422', async () => {
      mockPayPal({
        ...orderReadings(approved, { body: order('COMPLETED') }),
        ...refusal('capture', 'INSTRUMENT_DECLINED'),
      });
      const { service } = createService();

      await expect(service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) })).rejects.toThrow(
        'INSTRUMENT_DECLINED',
      );
    });

    it('keeps the PayPal error when the order cannot be read after a 422', async () => {
      mockPayPal({
        ...orderReadings(approved, { status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }),
        ...refusal('capture', 'INSTRUMENT_DECLINED'),
      });
      const { service } = createService();

      await expect(service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) })).rejects.toThrow(
        'INSTRUMENT_DECLINED',
      );
    });

    it('alerts receiving-limit-exceeded with session, order, debug id and amount', async () => {
      mockPayPal({ ...orderReadings(approved), ...refusal('capture', 'TRANSACTION_RECEIVING_LIMIT_EXCEEDED') });
      const { service, emitted } = createService();

      await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

      expect(emitted).toEqual([
        {
          name: 'paypal.alert',
          data: {
            kind: 'receiving-limit-exceeded',
            reference: 'payses_1',
            ids: { session_id: 'payses_1', paypal_order_id: 'ORDER1', debug_id: 'debug1' },
            amount: { currency_code: 'EUR', value: '10.50', breakdown: {} },
          },
        },
      ]);
    });

    it('alerts receiving-limit-exceeded with the session amount when the order cannot be read', async () => {
      mockPayPal({
        ...orderReadings(approved, { status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }),
        ...refusal('capture', 'TRANSACTION_RECEIVING_LIMIT_EXCEEDED'),
      });
      const { service, emitted } = createService();

      await expect(service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) })).rejects.toThrow(
        'TRANSACTION_RECEIVING_LIMIT_EXCEEDED',
      );

      expect(emitted).toMatchObject([{ data: { amount: { currency_code: 'EUR', value: '10.50' } } }]);
    });

    it.each(['TRANSACTION_LIMIT_EXCEEDED', 'INSTRUMENT_DECLINED'])(
      'sends no alert for other refusals (%s)',
      async (issue) => {
        mockPayPal({ ...orderReadings(approved), ...refusal('capture', issue) });
        const { service, emitted } = createService();

        await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

        expect(emitted).toEqual([]);
      },
    );
  });

  describe('for a declined session', () => {
    it('refuses to charge a declined session again', async () => {
      const calls = mockPayPal(getOrder(order('APPROVED')));
      const { service } = createService();
      const data = sessionData({ intent: 'CAPTURE', status: 'DECLINED' });

      expect(await service.authorizePayment({ data })).toEqual({ status: 'error', data });
      expect(calls.map(({ method }) => method)).toEqual(['GET']);
    });

    it('keeps a declined session declined while PayPal still awaits the payer', async () => {
      const calls = mockPayPal(getOrder(order('PAYER_ACTION_REQUIRED')));
      const { service } = createService();
      const data = sessionData({ intent: 'CAPTURE', status: 'DECLINED' });

      expect(await service.authorizePayment({ data })).toEqual({ status: 'error', data });
      expect(calls.map(({ method }) => method)).toEqual(['GET']);
    });

    it('records a capture PayPal made for a declined session', async () => {
      mockPayPal(getOrder(order('COMPLETED', capturedPayments)));
      const { service } = createService();

      const result = await service.authorizePayment({
        data: sessionData({ intent: 'CAPTURE', status: 'DECLINED' }),
      });

      expect(result.status).toBe('captured');
    });
  });

  it('throws for other PayPal errors', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { status: 500, body: errorBody('INTERNAL_SERVER_ERROR') },
    });
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toThrow(
      'PayPal authorize order failed: 500 INTERNAL_SERVER_ERROR',
    );
  });

  it('stores the fees of the capture made with the order unchanged', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/capture': {
        body: order('COMPLETED', { captures: [feeCapture(convertedReceivableBreakdown)] }),
      },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result.data).toMatchObject({ seller_receivable_breakdown: convertedReceivableBreakdown });
  });

  it('stores the fees of a capture that already exists at PayPal', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [feeCapture()] })));
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result.data).toMatchObject({ capture_id: 'CAP1', seller_receivable_breakdown: receivableBreakdown });
  });

  it('stores no fees while the capture is pending', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/capture': {
        body: order('COMPLETED', { captures: [captureOf('PENDING')] }),
      },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ intent: 'CAPTURE' }) });

    expect(result.data).not.toHaveProperty('seller_receivable_breakdown');
  });

  it('keeps the stored fees when the order is read again without a breakdown', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [captureWithoutBreakdown()] })));
    const { service } = createService();

    const result = await service.authorizePayment({
      data: sessionData({ intent: 'CAPTURE', seller_receivable_breakdown: receivableBreakdown }),
    });

    expect(result.data).toMatchObject({ seller_receivable_breakdown: receivableBreakdown });
  });
});
