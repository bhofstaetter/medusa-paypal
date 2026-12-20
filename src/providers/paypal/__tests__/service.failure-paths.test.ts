import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  capturedPayments,
  createService,
  mockPayPal,
  order,
  sessionData,
} from '../_testing';
import { recordedBody, recordedOrder, recordedReply } from './recorded';
import { authorizationOf, captureOf, errorBody } from './unrecordable';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T12:00:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
const notFound = recordedReply('order-created', 'get order unknown');
const NOT_FOUND = '404 INVALID_RESOURCE_ID (debug id debug15)';
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });
const refundInput = (key?: string) => ({
  amount: 5,
  data: sessionData({ capture_id: 'CAP1' }),
  context: key === undefined ? undefined : { idempotency_key: key },
});

describe('request headers', () => {
  it('asks PayPal for the representation on authorize, capture and refund', async () => {
    const calls = mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
      'POST /v2/payments/captures/CAP1/refund': { body: recordedBody('authorize-capture-refund', 'refund') },
    });
    const { service } = createService();
    await service.authorizePayment({ data: sessionData() });
    await service.refundPayment(refundInput('k1'));

    expect(calls.filter((call) => call.method === 'POST').map((call) => call.headers.prefer)).toEqual([
      'return=representation',
      'return=representation',
    ]);
    expect(calls.map((call) => call.headers['content-type'])).toEqual(Array(4).fill('application/json'));
  });

  it('asks PayPal for the representation on capture', async () => {
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': { body: recordedBody('authorize-capture-refund', 'capture') },
    });
    const { service } = createService();

    await service.capturePayment({ data: authorized });

    expect(calls[1]?.headers.prefer).toBe('return=representation');
  });

  it('sends no Prefer header on a plain request', async () => {
    const calls = mockPayPal(getOrder(recordedOrder('PAYER_ACTION_REQUIRED')));
    const { service } = createService();

    await service.retrievePayment({ data: sessionData() });

    expect(calls[0]?.headers).not.toHaveProperty('prefer');
  });
});

describe('PayPal errors name the failed operation', () => {
  it('get order', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': notFound });
    const { service } = createService();

    await expect(service.retrievePayment({ data: sessionData() })).rejects.toThrow(
      `PayPal get order failed: ${NOT_FOUND}`,
    );
  });

  it('capture', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/capture': notFound,
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toThrow(`PayPal capture failed: ${NOT_FOUND}`);
  });

  it('reauthorize', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 5)] })),
      'POST /v2/payments/authorizations/AUTH1/reauthorize': notFound,
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toThrow(
      `PayPal reauthorize failed: ${NOT_FOUND}`,
    );
  });

  it('refund', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', capturedPayments)),
      'POST /v2/payments/captures/CAP1/refund': notFound,
    });
    const { service } = createService();

    await expect(service.refundPayment(refundInput('k1'))).rejects.toThrow(`PayPal refund failed: ${NOT_FOUND}`);
  });

  it('update order', async () => {
    mockPayPal({ ...getOrder(recordedOrder('PAYER_ACTION_REQUIRED')), 'PATCH /v2/checkout/orders/ORDER1': notFound });
    const { service } = createService();

    await expect(
      service.updatePayment({ data: sessionData(), amount: 20, currency_code: 'eur', context: undefined }),
    ).rejects.toThrow(`PayPal update order failed: ${NOT_FOUND}`);
  });
});

const aged = () => getOrder(order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 5)] }));
const reauthorize = (reply: { status?: number; body?: unknown }) => ({
  'POST /v2/payments/authorizations/AUTH1/reauthorize': reply,
});

describe('reauthorization failures', () => {
  it('refuses a reauthorization that PayPal did not create', async () => {
    mockPayPal({ ...aged(), ...reauthorize({ status: 201, body: { ...authorizationOf('PENDING'), id: 'AUTH2' } }) });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: 'PayPal reauthorization of AUTH1 returned status PENDING, the payment cannot be captured',
    });
  });

  it('explains an authorization that expired during the reauthorization', async () => {
    mockPayPal({
      ...aged(),
      ...reauthorize({ status: 422, body: errorBody('UNPROCESSABLE_ENTITY', 'AUTHORIZATION_EXPIRED') }),
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message:
        'PayPal authorization AUTH1 expired or voided, the payment can no longer be captured; for a checkout order cancel the order and let the customer order again, for a payment link do not cancel the order (that also refunds the paid main payment), abandon the link payment in the payment link widget on the order and create a new payment link (if that action is missing or refuses, e.g. after a failed or pending capture, check the payment in PayPal and settle it there; do not cancel the order); the hourly reconciliation reports it as authorization-uncaptured, for a payment link as authorization-uncaptured-payment-link',
    });
  });

  it('reports the capture expiry after any other refused reauthorization', async () => {
    mockPayPal({
      ...aged(),
      ...reauthorize({ status: 422, body: errorBody('UNPROCESSABLE_ENTITY', 'AUTH_CURRENCY_MISMATCH') }),
      'POST /v2/payments/authorizations/AUTH1/capture': recordedReply('authorize-capture-refund', 'capture expired'),
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: expect.stringContaining('AUTH1 expired or voided'),
    });
  });

  it('passes on an error that is not a 422', async () => {
    mockPayPal({ ...aged(), ...reauthorize({ status: 403, body: errorBody('NOT_AUTHORIZED', 'PERMISSION_DENIED') }) });
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      httpStatus: 403,
      paypalIssues: ['PERMISSION_DENIED'],
    });
  });

  it('passes on an invalid authorization id untouched', async () => {
    mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorizationAged('AUTH/1', 5)] })));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment id has an invalid format',
    });
  });
});

describe('authorizePayment', () => {
  const declined = recordedBody<{ details: object[] }>('order-created', 'authorize declined');

  it('recognizes a declined instrument among several issues', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      // Another issue listed before the recorded INSTRUMENT_DECLINED
      'POST /v2/checkout/orders/ORDER1/authorize': {
        ...recordedReply('order-created', 'authorize declined'),
        body: {
          ...declined,
          details: [{ issue: 'AUTH_CURRENCY_MISMATCH' }, ...declined.details],
        },
      },
    });
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData() });

    expect(result).toEqual({ status: 'error', data: sessionData({ status: 'DECLINED' }) });
  });
});

describe('refundPayment', () => {
  it('names the missing idempotency key', async () => {
    mockPayPal({});
    const { service } = createService();

    await expect(service.refundPayment(refundInput())).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal refund needs an idempotency key',
    });
  });
});

describe('cancelPayment', () => {
  it('names the capture that blocks the cancellation', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [{ ...captureOf('PENDING'), id: 'CAP9' }] })));
    const { service } = createService();

    const cancel = service.cancelPayment({ data: sessionData(), context: { idempotency_key: 'pay_1' } });

    await expect(cancel).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: 'PayPal order ORDER1 has capture CAP9 (PENDING), cancel refused; refund it instead',
    });
  });

  it('voids the authorization of the data when the order lists none', async () => {
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED')),
      'POST /v2/payments/authorizations/AUTH9/void': { status: 204 },
    });
    const { service } = createService();

    const result = await service.cancelPayment({
      data: sessionData({ authorization_id: 'AUTH9' }),
      context: { idempotency_key: 'pay_1' },
    });

    expect(result.data).toStrictEqual(sessionData({ authorization_id: 'AUTH9', status: 'VOIDED' }));
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain('POST /v2/payments/authorizations/AUTH9/void');
  });

  it('rethrows the void error when the authorization cannot be looked up either and raises a void-failed alarm', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/void': recordedReply('void-authorization', 'void again'),
      'GET /v2/payments/authorizations/AUTH1': notFound,
    });
    const { service, emitted } = createService();

    await expect(service.cancelPayment({ data: authorized, context: { idempotency_key: 'pay_1' } })).rejects.toThrow(
      'PayPal void failed: 422',
    );
    expect(emitted.map(({ data }) => data)).toMatchObject([
      { kind: 'void-failed', reference: 'payses_1', ids: { authorization_id: 'AUTH1', payment_id: 'pay_1' } },
    ]);
  });

  it('rethrows an order read error and raises a void-failed alarm without an amount', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': notFound });
    const { service, emitted, logged } = createService();

    await expect(service.cancelPayment({ data: authorized, context: { idempotency_key: 'pay_1' } })).rejects.toThrow(
      `PayPal get order failed: ${NOT_FOUND}`,
    );
    expect({ emitted, logged }).toEqual({
      emitted: [
        {
          name: 'paypal.alert',
          data: {
            kind: 'void-failed',
            reference: 'payses_1',
            ids: { session_id: 'payses_1', paypal_order_id: 'ORDER1', authorization_id: 'AUTH1', payment_id: 'pay_1' },
          },
        },
      ],
      logged: [
        expect.stringMatching(/^\[paypal\] ALERT void-failed .*"authorization_id":"AUTH1".*get order failed: 404/),
      ],
    });
  });
});

describe('deletePayment', () => {
  it('alerts with the capture of an order that lists no authorization', async () => {
    mockPayPal(getOrder(order('COMPLETED', capturedPayments)));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: sessionData({ status: 'COMPLETED' }) })).rejects.toThrow(
      'holds capture CAP1',
    );

    expect(logged).toEqual([
      '[paypal] ALERT delete {"session_id":"payses_1","paypal_order_id":"ORDER1","capture_id":"CAP1"}',
    ]);
  });
});
