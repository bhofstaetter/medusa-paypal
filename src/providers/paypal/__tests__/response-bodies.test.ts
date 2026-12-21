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
import { SIGNED_HEADERS, capturedData, orderWithRefund, paths } from './response-body-cases';
import { json, recordedToken, stubPayPal } from './transport-stub';
import { VERIFIED, brokenAt } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const CAPTURE_0 = ['purchase_units', 0, 'payments', 'captures', 0];
const AUTHORIZATION_0 = ['purchase_units', 0, 'payments', 'authorizations', 0];
const REFUND_1 = { context: { idempotency_key: 'refund_1' } };
const RECORDED_REF1 = { context: { idempotency_key: 'paypal-refund:REF1:3.00' } };

const captured = () => order('COMPLETED', capturedPayments);
const authorized = () => order('APPROVED', authorizedPayments);
const withoutCaptureId = () => brokenAt(captured(), [...CAPTURE_0, 'id']);
const withoutAuthorizationId = () => brokenAt(authorized(), [...AUTHORIZATION_0, 'id']);
const recordedCaptureAnswer = () => recordedBody<{ id: string }>('authorize-capture-refund', 'capture');
const recordedRefundAnswer = () => recordedBody('authorize-capture-refund', 'refund');
const voided = () => new Response(null, { status: 204 });
const client = () => new PayPalClient('id', 'secret', 'sandbox');

const UNREADABLE = 'PayPal answered in a form the plugin cannot read';

describe('a PayPal answer that lacks fields or has them in another type', () => {
  it('creates the session of an order without id and stores no order id', async () => {
    const stub = stubPayPal({ api: [json(brokenAt(recordedBody('order-created', 'create order'), ['id']))] });

    const { data } = await createService().service.initiatePayment({
      amount: 10.5,
      currency_code: 'eur',
      data: { session_id: 'payses_1' },
    });

    expect({ orderId: data?.['paypal_order_id'], status: data?.['status'] }).toEqual({
      orderId: undefined,
      status: 'PAYER_ACTION_REQUIRED',
    });
    expect(paths(stub)).toEqual(['POST /v2/checkout/orders']);
  });

  it('authorizes as captured when the listed capture has no id', async () => {
    stubPayPal({ api: [json(withoutCaptureId())] });

    const { status, data } = await createService().service.authorizePayment({ data: sessionData() });

    expect({ status, captureId: data?.['capture_id'] }).toEqual({ status: 'captured', captureId: undefined });
  });

  it('authorizes when the answer to the authorize request lists an authorization without id', async () => {
    const stub = stubPayPal({ api: [json(order('APPROVED')), json(withoutAuthorizationId(), 201)] });

    const { status, data } = await createService().service.authorizePayment({ data: sessionData() });

    expect({ status, authorizationId: data?.['authorization_id'] }).toEqual({
      status: 'authorized',
      authorizationId: null,
    });
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/checkout/orders/ORDER1/authorize']);
  });

  it('takes the capture without id from the order read after a refused authorize request', async () => {
    const declined = recordedReply('order-created', 'authorize declined');
    stubPayPal({
      api: [json(order('APPROVED')), json(declined.body, declined.status), json(withoutCaptureId())],
    });

    const { status, data } = await createService().service.authorizePayment({ data: sessionData() });

    expect({ status, captureId: data?.['capture_id'] }).toEqual({ status: 'captured', captureId: undefined });
  });

  it('asks PayPal to capture an authorization that the order lists without id', async () => {
    const stub = stubPayPal({ api: [json(withoutAuthorizationId()), json(recordedCaptureAnswer(), 201)] });

    const { data } = await createService().service.capturePayment({ data: sessionData() });

    expect(data?.['capture_id']).toBe(recordedCaptureAnswer().id);
    expect(paths(stub)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/undefined/capture',
    ]);
  });

  it('books the capture when the answer to the capture request has no id', async () => {
    stubPayPal({ api: [json(authorized()), json(brokenAt(recordedCaptureAnswer(), ['id']), 201)] });

    const { data } = await createService().service.capturePayment({ data: sessionData() });

    expect({ status: data?.['status'], captureId: data?.['capture_id'] }).toEqual({
      status: 'COMPLETED',
      captureId: undefined,
    });
  });

  it('fails the capture when the answer to the capture request is null', async () => {
    stubPayPal({ api: [json(authorized()), json(null, 201)] });

    await expect(createService().service.capturePayment({ data: sessionData() })).rejects.toThrow(
      'PayPal capture failed: 201 INVALID_RESPONSE_BODY',
    );
  });

  it('captures after a reauthorization without id', async () => {
    const reauthorized = brokenAt(recordedBody('authorize-capture-refund', 'get authorization'), ['id']);
    const stub = stubPayPal({
      api: [
        json(order('APPROVED', { authorizations: [authorizationAged('AUTH1', 4)] })),
        json(reauthorized, 201),
        json(recordedCaptureAnswer(), 201),
      ],
    });

    const { data } = await createService().service.capturePayment({ data: sessionData() });

    expect(data?.['capture_id']).toBe(recordedCaptureAnswer().id);
    expect(paths(stub)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/reauthorize',
      'POST /v2/payments/authorizations/undefined/capture',
    ]);
  });

  it('cancels without a void when neither the order nor the session names the authorization', async () => {
    const stub = stubPayPal({ api: [json(withoutAuthorizationId())] });

    const canceled = await createService().service.cancelPayment({
      data: sessionData(),
      context: { idempotency_key: 'pay_1' },
    });

    expect(canceled.data?.['authorization_id']).toBeNull();
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('voids the authorization of the session when the order lists it without status', async () => {
    const stub = stubPayPal({ api: [json(brokenAt(authorized(), [...AUTHORIZATION_0, 'status'])), voided()] });

    const canceled = await createService().service.cancelPayment({
      data: sessionData({ authorization_id: 'AUTH1' }),
      context: { idempotency_key: 'pay_1' },
    });

    expect(canceled.data?.['status']).toBe('VOIDED');
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/payments/authorizations/AUTH1/void']);
  });

  it.each([
    ['an order that is null', null],
    ['authorizations that are no list', brokenAt(authorized(), AUTHORIZATION_0.slice(0, -1), 7)],
    ['an authorization that is null', brokenAt(authorized(), AUTHORIZATION_0, null)],
  ])('fails the cancel without a void and without an alert for %s', async (_name, body) => {
    const stub = stubPayPal({ api: [json(body)] });
    const { service, logged } = createService();

    const canceled = service.cancelPayment({ data: sessionData(), context: { idempotency_key: 'pay_1' } });

    await expect(canceled).rejects.toThrow(UNREADABLE);
    expect({ logged, requests: paths(stub) }).toEqual({ logged: [], requests: ['GET /v2/checkout/orders/ORDER1'] });
  });

  it('retrieves an order whose listed capture has no id', async () => {
    stubPayPal({ api: [json(withoutCaptureId())] });

    const { data } = await createService().service.retrievePayment({ data: sessionData() });

    expect({ status: data?.['status'], captureId: data?.['capture_id'] }).toEqual({
      status: 'COMPLETED',
      captureId: undefined,
    });
  });

  it('reads the payment as pending when the listed capture has no status', async () => {
    stubPayPal({ api: [json(brokenAt(captured(), [...CAPTURE_0, 'status']))] });

    await expect(createService().service.getPaymentStatus({ data: sessionData() })).resolves.toEqual({
      status: 'pending',
    });
  });

  it('asks PayPal to void an authorization that the order of a deleted marked session lists without id', async () => {
    const stub = stubPayPal({ api: [json(withoutAuthorizationId()), voided()] });
    const data = sessionData({ status: 'APPROVED', payment_requested_at: '2026-01-01T00:00:00Z' });

    await expect(createService().service.deletePayment({ data })).resolves.toEqual({ data });
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/payments/authorizations/undefined/void']);
  });

  it('removes the items with the new amount when the order lists its items as text', async () => {
    const withItems = recordedBody<object>('order-created-with-details', 'update amount');
    const stub = stubPayPal({ api: [json(brokenAt(withItems, ['purchase_units', 0, 'items'], 'items')), voided()] });

    await createService().service.updatePayment({ amount: 20, currency_code: 'EUR', data: sessionData() });

    const unit = "/purchase_units/@reference_id=='default'";
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'PATCH /v2/checkout/orders/ORDER1']);
    expect(stub.apiRequests().map(({ method, body }) => [method, body])).toEqual([
      ['GET', undefined],
      [
        'PATCH',
        JSON.stringify([
          { op: 'remove', path: `${unit}/items` },
          { op: 'replace', path: `${unit}/amount`, value: { currency_code: 'EUR', value: '20.00' } },
        ]),
      ],
    ]);
  });

  it('counts an order whose capture has no status as holding no money for a deleted session', async () => {
    stubPayPal({ api: [json(VERIFIED), json(brokenAt(captured(), [...CAPTURE_0, 'status']))] });
    const { service, logged } = createService({ missingSessions: ['payses_1'] });
    const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');
    event.resource['custom_id'] = 'payses_1';

    const result = await service.getWebhookActionAndData({
      data: event,
      rawData: JSON.stringify(event),
      headers: SIGNED_HEADERS,
    });

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([
      '[paypal] Webhook PAYMENT.CAPTURE.COMPLETED ignored: payment session payses_1 was deleted',
    ]);
  });
});

describe('a refund answer that lacks fields or has them in another type', () => {
  it('refunds nothing when the order lists a refund without id', async () => {
    const stub = stubPayPal({
      api: [json(brokenAt(orderWithRefund(), ['purchase_units', 0, 'payments', 'refunds', 0, 'id']))],
    });

    const refunded = createService().service.refundPayment({ amount: 3, data: capturedData, ...REFUND_1 });

    await expect(refunded).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringMatching(/^PayPal holds refund undefined of another Medusa refund /),
    });
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('refunds nothing when the order lists a refund whose session id is a number', async () => {
    const listed = brokenAt(orderWithRefund(), ['purchase_units', 0, 'payments', 'refunds', 0, 'custom_id'], 7);
    const stub = stubPayPal({ api: [json(listed)] });

    const refunded = createService().service.refundPayment({ amount: 3, data: capturedData, ...REFUND_1 });

    await expect(refunded).rejects.toThrow(UNREADABLE);
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('books the refund when the answer to the refund request has no id', async () => {
    stubPayPal({ api: [json(captured()), json(brokenAt(recordedRefundAnswer(), ['id']), 201)] });

    const { data } = await createService().service.refundPayment({ amount: 3, data: capturedData, ...REFUND_1 });

    expect({ ids: data?.['paypal_refund_ids'], fees: data?.['seller_payable_breakdowns'] }).toMatchObject({
      ids: [undefined],
      fees: { undefined: { net_amount: { currency_code: 'EUR', value: '2.94' } } },
    });
  });

  it('records no PayPal refund whose link has no address', async () => {
    const refund = brokenAt(recordedBody('authorize-capture-refund', 'get refund'), ['links', 1, 'href']);
    stubPayPal({ api: [json(refund), json(orderWithRefund())] });

    const recorded = createService().service.refundPayment({ amount: 3, data: capturedData, ...RECORDED_REF1 });

    await expect(recorded).rejects.toThrow(UNREADABLE);
  });

  it.each([
    ['are no list', 7],
    ['hold null', [null]],
  ])('records no PayPal refund whose links %s', async (_name, links) => {
    const refund = brokenAt(recordedBody('authorize-capture-refund', 'get refund'), ['links'], links);
    stubPayPal({ api: [json(refund), json(orderWithRefund())] });

    const recorded = createService().service.refundPayment({ amount: 3, data: capturedData, ...RECORDED_REF1 });

    await expect(recorded).rejects.toThrow(UNREADABLE);
  });

  it('records a refund from PayPal whose answer has no id', async () => {
    const refund = brokenAt(recordedBody('authorize-capture-refund', 'get refund'), ['id']);
    stubPayPal({ api: [json(refund), json(orderWithRefund())] });

    const { data } = await createService().service.refundPayment({ amount: 3, data: capturedData, ...RECORDED_REF1 });

    expect({ ids: data?.['paypal_refund_ids'], booked: data?.['paypal_refund_booked_values'] }).toEqual({
      ids: [undefined],
      booked: { undefined: '3.00' },
    });
  });
});

describe('a webhook signature answer without a readable status', () => {
  it('rejects a verification status that is not text', async () => {
    stubPayPal({ api: [json(brokenAt(VERIFIED, ['verification_status'], 1))] });
    const checked = checkWebhookSignature(client(), 'WH1', '{}', SIGNED_HEADERS);

    await expect(checked).resolves.toBe('rejected');
  });

  it('fails when PayPal answers the check with null', async () => {
    stubPayPal({ api: [json(null)] });

    await expect(checkWebhookSignature(client(), 'WH1', '{}', SIGNED_HEADERS)).rejects.toThrow(
      'PayPal verify webhook signature failed: 200 INVALID_RESPONSE_BODY',
    );
  });
});

describe('an authentication answer that lacks fields or has them in another type', () => {
  it('sends the request without a usable token when the token answer has no access token', async () => {
    const stub = stubPayPal({ token: () => json(brokenAt(recordedToken, ['access_token'])) });

    await client().request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

    expect(stub.apiRequests().map(({ headers }) => headers['authorization'])).toEqual(['Bearer undefined']);
  });

  it.each([['without lifetime'], ['with the lifetime null', null]])(
    'asks for a new token before each request when the token comes %s',
    async (_name, ...lifetime) => {
      const stub = stubPayPal({ token: () => json(brokenAt(recordedToken, ['expires_in'], ...lifetime)) });
      const paypal = client();

      await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });
      await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

      expect({ tokens: stub.tokenRequests().length, requests: stub.apiRequests().length }).toEqual({
        tokens: 2,
        requests: 2,
      });
    },
  );

  it('fails before any API request when the token answer is null', async () => {
    const stub = stubPayPal({ token: () => json(null) });

    await expect(
      client().request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() }),
    ).rejects.toThrow(UNREADABLE);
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
