import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizedPayments,
  capturedOrderRoute,
  capturedPayments,
  createService,
  mockPayPal,
  order,
  sessionData,
} from '../_testing';
import { PayPalProviderService } from '../lib/service';
import { recordedBody, recordedEvent, recordedOrder, recordedReply } from './recorded';
import { authorizationOf, VERIFIED } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const createOrder = { 'POST /v2/checkout/orders': recordedReply('order-created', 'create order') };
const updated = recordedReply('order-created', 'update amount #2');

describe('retrievePayment', () => {
  it('returns the payment data with the live order status, not the PayPal order', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('APPROVED') } });
    const { service } = createService();

    expect(await service.retrievePayment({ data: sessionData() })).toEqual({
      data: sessionData({ status: 'APPROVED' }),
    });
  });
});

describe('getPaymentStatus', () => {
  it.each([
    ['CREATED', recordedOrder('CREATED'), 'pending'],
    ['APPROVED', order('APPROVED'), 'pending'],
    ['PAYER_ACTION_REQUIRED', recordedOrder('PAYER_ACTION_REQUIRED'), 'requires_more'],
    ['VOIDED', order('VOIDED'), 'canceled'],
    ['COMPLETED', order('COMPLETED', authorizedPayments), 'authorized'],
    ['COMPLETED', order('COMPLETED', capturedPayments), 'captured'],
    ['COMPLETED', order('COMPLETED', { authorizations: [authorizationOf('VOIDED')] }), 'canceled'],
  ])('maps %s to the Medusa status', async (_status, body, expected) => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body } });
    const { service } = createService();

    expect(await service.getPaymentStatus({ data: sessionData() })).toEqual({ status: expected });
  });

  it('throws when PayPal fails instead of reporting pending', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { status: 503 } });
    const { service } = createService();

    await expect(service.getPaymentStatus({ data: sessionData() })).rejects.toMatchObject({
      message: 'PayPal get order failed: 503 UNKNOWN',
    });
  });
});

describe('PayPal endpoints used by the provider', () => {
  type Operation = [
    string,
    Record<string, { status?: number; body?: unknown }>,
    (service: PayPalProviderService) => unknown,
  ];
  const verified = { 'POST /v1/notifications/verify-webhook-signature': { body: VERIFIED } };
  const authorizedOrder = { 'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED', authorizedPayments) } };
  const authorization = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });
  const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');

  it.each<Operation>([
    [
      'initiatePayment',
      createOrder,
      (s) => s.initiatePayment({ amount: 1, currency_code: 'EUR', data: { session_id: 's' } }),
    ],
    [
      'authorizePayment',
      {
        'GET /v2/checkout/orders/ORDER1': { body: order('APPROVED') },
        'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED', authorizedPayments) },
      },
      (s) => s.authorizePayment({ data: sessionData() }),
    ],
    [
      'capturePayment',
      {
        ...authorizedOrder,
        'POST /v2/payments/authorizations/AUTH1/capture': { body: recordedBody('authorize-capture-refund', 'capture') },
      },
      (s) => s.capturePayment({ data: authorization }),
    ],
    [
      'refundPayment',
      {
        ...capturedOrderRoute(),
        'POST /v2/payments/captures/CAP1/refund': { body: recordedBody('authorize-capture-refund', 'refund') },
      },
      (s) =>
        s.refundPayment({ amount: 3, data: sessionData({ capture_id: 'CAP1' }), context: { idempotency_key: 'k1' } }),
    ],
    [
      'cancelPayment',
      { ...authorizedOrder, 'POST /v2/payments/authorizations/AUTH1/void': { status: 204 } },
      (s) => s.cancelPayment({ data: authorization, context: { idempotency_key: 'pay_1' } }),
    ],
    [
      'deletePayment',
      { ...authorizedOrder, 'POST /v2/payments/authorizations/AUTH1/void': { status: 204 } },
      (s) => s.deletePayment({ data: authorization }),
    ],
    ['getPaymentStatus', authorizedOrder, (s) => s.getPaymentStatus({ data: sessionData() })],
    ['retrievePayment', authorizedOrder, (s) => s.retrievePayment({ data: sessionData() })],
    [
      'updatePayment',
      { ...authorizedOrder, 'PATCH /v2/checkout/orders/ORDER1': updated },
      (s) => s.updatePayment({ amount: 20, currency_code: 'EUR', data: sessionData() }),
    ],
    [
      'getWebhookActionAndData',
      verified,
      (s) =>
        s.getWebhookActionAndData({
          data: event,
          rawData: JSON.stringify(event),
          headers: {
            'paypal-auth-algo': 'SHA256withRSA',
            'paypal-cert-url': 'https://api.paypal.com/cert.pem',
            'paypal-transmission-id': 'tx1',
            'paypal-transmission-sig': 'sig1',
            'paypal-transmission-time': '2026-01-01T00:00:00Z',
          },
        }),
    ],
  ])('never uses the Transaction Search in %s', async (_name, routes, run) => {
    const calls = mockPayPal(routes);
    const { service } = createService();

    await run(service);

    expect({
      asked: calls.length > 0,
      searches: calls.filter((call) => call.path.startsWith('/v1/reporting/')),
    }).toEqual({
      asked: true,
      searches: [],
    });
  });
});

describe('validateOptions', () => {
  const valid = { client_id: 'a', client_secret: 'b', webhook_id: 'c' };

  it('accepts a valid set', () => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment: 'production' })).not.toThrow();
  });

  it.each(['client_id', 'client_secret', 'webhook_id'])('names the missing option %s', (name) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, [name]: undefined })).toThrow(name);
  });

  it('rejects an unknown environment', () => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment: 'live' })).toThrow('environment');
  });
});
