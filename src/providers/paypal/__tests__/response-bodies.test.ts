import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  capturedPayments,
  createService,
  order,
  sessionData,
  stringMatching,
} from '../_testing';
import { PayPalClient } from '../lib/paypal-client';
import { checkWebhookSignature } from '../lib/webhook-signature';
import { recordedBody, recordedEvent, recordedReply } from './recorded';
import { json, recordedToken, stubPayPal } from './transport-stub';
import { VERIFIED, brokenAt } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const INVALID = { httpStatus: 200, paypalIssues: ['INVALID_RESPONSE_BODY'] };
const CAPTURE_0 = ['purchase_units', 0, 'payments', 'captures', 0];
const AUTHORIZATION_0 = ['purchase_units', 0, 'payments', 'authorizations', 0];

const captured = () => order('COMPLETED', capturedPayments);
const authorized = () => order('APPROVED', authorizedPayments);
const withoutCaptureId = () => brokenAt(captured(), [...CAPTURE_0, 'id']);
const withoutAuthorizationId = () => brokenAt(authorized(), [...AUTHORIZATION_0, 'id']);
const client = () => new PayPalClient('id', 'secret', 'sandbox');
const paths = (stub: ReturnType<typeof stubPayPal>) =>
  stub.apiRequests().map(({ method, url }) => `${method} ${new URL(url).pathname}`);

describe('a PayPal answer that does not have the shape the caller reads', () => {
  it('fails the creation of an order without id instead of storing a session without PayPal order', async () => {
    const stub = stubPayPal({ api: [json(brokenAt(recordedBody('order-created', 'create order'), ['id']))] });

    const initiated = createService().service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    await expect(initiated).rejects.toMatchObject(INVALID);
    expect(paths(stub)).toEqual(['POST /v2/checkout/orders']);
  });

  it('fails the authorization when the listed capture has no id', async () => {
    stubPayPal({ api: [json(withoutCaptureId())] });

    await expect(createService().service.authorizePayment({ data: sessionData() })).rejects.toMatchObject(INVALID);
  });

  it('fails the authorization when the answer to the authorize request lists an authorization without id', async () => {
    const stub = stubPayPal({ api: [json(order('APPROVED')), json(withoutAuthorizationId(), 201)] });

    await expect(createService().service.authorizePayment({ data: sessionData() })).rejects.toMatchObject({
      ...INVALID,
      httpStatus: 201,
    });
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/checkout/orders/ORDER1/authorize']);
  });

  it('keeps the refusal of the authorize request when the order read after it has a capture without id', async () => {
    const declined = recordedReply('order-created', 'authorize declined');
    stubPayPal({
      api: [json(order('APPROVED')), json(declined.body, declined.status), json(withoutCaptureId())],
    });

    await expect(createService().service.authorizePayment({ data: sessionData() })).rejects.toMatchObject({
      httpStatus: 422,
    });
  });

  it('captures nothing when the order lists an authorization without id', async () => {
    const stub = stubPayPal({ api: [json(withoutAuthorizationId())] });

    await expect(createService().service.capturePayment({ data: sessionData() })).rejects.toMatchObject(INVALID);
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('fails the capture when the answer to the capture request has no id', async () => {
    const capture = brokenAt(recordedBody('authorize-capture-refund', 'capture'), ['id']);
    stubPayPal({ api: [json(authorized()), json(capture, 201)] });

    await expect(createService().service.capturePayment({ data: sessionData() })).rejects.toMatchObject({
      ...INVALID,
      httpStatus: 201,
    });
  });

  it('captures nothing when the reauthorization has no id', async () => {
    const reauthorized = brokenAt(recordedBody('authorize-capture-refund', 'get authorization'), ['id']);
    const stub = stubPayPal({
      api: [json(order('APPROVED', { authorizations: [authorizationAged('AUTH1', 4)] })), json(reauthorized, 201)],
    });

    await expect(createService().service.capturePayment({ data: sessionData() })).rejects.toMatchObject({
      ...INVALID,
      httpStatus: 201,
    });
    expect(paths(stub)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/reauthorize',
    ]);
  });

  it('fails the cancel when the order lists an authorization without id', async () => {
    stubPayPal({ api: [json(withoutAuthorizationId())] });

    const canceled = createService().service.cancelPayment({
      data: sessionData(),
      context: { idempotency_key: 'pay_1' },
    });

    await expect(canceled).rejects.toMatchObject(INVALID);
  });

  it('fails the retrieval when the listed capture has no id', async () => {
    stubPayPal({ api: [json(withoutCaptureId())] });

    await expect(createService().service.retrievePayment({ data: sessionData() })).rejects.toMatchObject(INVALID);
  });

  it('fails the status lookup when the listed capture has no status', async () => {
    stubPayPal({ api: [json(brokenAt(captured(), [...CAPTURE_0, 'status']))] });

    await expect(createService().service.getPaymentStatus({ data: sessionData() })).rejects.toMatchObject(INVALID);
  });

  it('fails the deletion of a marked session when the order lists an authorization without id', async () => {
    const stub = stubPayPal({ api: [json(withoutAuthorizationId())] });
    const data = sessionData({ status: 'APPROVED', payment_requested_at: '2026-01-01T00:00:00Z' });

    await expect(createService().service.deletePayment({ data })).rejects.toMatchObject(INVALID);
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('changes no amount when the order lists its items as something other than a list', async () => {
    const withItems = recordedBody<object>('order-created-with-details', 'update amount');
    const stub = stubPayPal({ api: [json(brokenAt(withItems, ['purchase_units', 0, 'items'], 'items'))] });

    const updated = createService().service.updatePayment({ amount: 20, currency_code: 'EUR', data: sessionData() });

    await expect(updated).rejects.toMatchObject(INVALID);
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('counts an order whose capture has no status as holding money for a deleted session', async () => {
    stubPayPal({ api: [json(VERIFIED), json(brokenAt(captured(), [...CAPTURE_0, 'status']))] });
    const { service, logged } = createService({ missingSessions: ['payses_1'] });
    const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');
    event.resource['custom_id'] = 'payses_1';

    const result = await service.getWebhookActionAndData({
      data: event,
      rawData: JSON.stringify(event),
      headers: {
        'paypal-auth-algo': 'SHA256withRSA',
        'paypal-cert-url': 'https://api.paypal.com/cert.pem',
        'paypal-transmission-id': 'tx-1',
        'paypal-transmission-sig': 'sig',
        'paypal-transmission-time': '2026-01-01T00:00:00Z',
      },
    });

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([stringMatching(/^\[paypal\] ALERT deleted-session /)]);
  });
});

describe('a refund answer that does not have the shape the caller reads', () => {
  const capturedData = sessionData({ capture_id: 'CAP1', authorization_id: 'AUTH1', status: 'COMPLETED' });

  it('refunds nothing when the order lists a refund without id', async () => {
    const withRefund = brokenAt(captured(), ['purchase_units', 0, 'payments'], {
      ...capturedPayments,
      refunds: [recordedBody('authorize-capture-refund', 'get refund')],
    });
    const stub = stubPayPal({
      api: [json(brokenAt(withRefund, ['purchase_units', 0, 'payments', 'refunds', 0, 'id']))],
    });

    const refunded = createService().service.refundPayment({
      amount: 3,
      data: capturedData,
      context: { idempotency_key: 'refund_1' },
    });

    await expect(refunded).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringMatching(/^PayPal holds refund undefined of another Medusa refund /),
    });
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('fails the refund when the answer to the refund request has no id', async () => {
    const refund = brokenAt(recordedBody('authorize-capture-refund', 'refund'), ['id']);
    stubPayPal({ api: [json(captured()), json(refund, 201)] });

    const refunded = createService().service.refundPayment({
      amount: 3,
      data: capturedData,
      context: { idempotency_key: 'refund_1' },
    });

    await expect(refunded).rejects.toMatchObject({ ...INVALID, httpStatus: 201 });
  });

  it('records no PayPal refund whose link has no address', async () => {
    const refund = brokenAt(recordedBody('authorize-capture-refund', 'get refund'), ['links', 1, 'href']);
    stubPayPal({ api: [json(refund)] });

    const recorded = createService().service.refundPayment({
      amount: 3,
      data: capturedData,
      context: { idempotency_key: 'paypal-refund:REF1:3.00' },
    });

    await expect(recorded).rejects.toMatchObject(INVALID);
  });
});

describe('a webhook signature answer with a status that is no text', () => {
  it('rejects a verification status that is not text', async () => {
    stubPayPal({ api: [json(brokenAt(VERIFIED, ['verification_status'], 1))] });
    const headers = {
      'paypal-auth-algo': 'SHA256withRSA',
      'paypal-cert-url': 'https://api.paypal.com/cert.pem',
      'paypal-transmission-id': 'tx-1',
      'paypal-transmission-sig': 'sig',
      'paypal-transmission-time': '2026-01-01T00:00:00Z',
    };

    const checked = checkWebhookSignature(client(), 'WH1', '{}', headers);

    await expect(checked).resolves.toBe('rejected');
  });
});

describe('an authentication answer that does not have the shape the client reads', () => {
  it('fails before any API request when the token answer has no access token', async () => {
    const stub = stubPayPal({ token: () => json(brokenAt(recordedToken, ['access_token'])) });

    await expect(
      client().request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() }),
    ).rejects.toMatchObject({
      ...INVALID,
      message: stringMatching(/^PayPal authentication failed: 200 INVALID_RESPONSE_BODY/),
    });
    expect(stub.apiRequests()).toEqual([]);
  });

  it('keeps a token whose lifetime PayPal sends as text', async () => {
    const stub = stubPayPal({ token: () => json({ ...recordedToken, expires_in: String(recordedToken.expires_in) }) });
    const paypal = client();

    await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });
    await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

    expect(stub.tokenRequests()).toHaveLength(1);
  });

  it('names the error of an error answer whose details are no list', async () => {
    const unknown = recordedReply('order-created', 'get order unknown');
    stubPayPal({ api: [json(brokenAt(unknown.body, ['details'], { issue: 'INVALID_RESOURCE_ID' }), 404)] });

    await expect(
      client().request('get order', 'GET', '/v2/checkout/orders/ORDER3', { schema: z.unknown() }),
    ).rejects.toMatchObject({
      httpStatus: 404,
      paypalIssues: ['RESOURCE_NOT_FOUND'],
    });
  });
});
