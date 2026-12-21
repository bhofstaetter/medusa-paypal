import { PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorizedPayments, capturedPayments, createService, order, sessionData, stringMatching } from '../_testing';
import { PayPalClient, isUnknownToPayPal } from '../lib/paypal-client';
import { recordedBody, recordedEvent, recordedReply } from './recorded';
import { json, stubPayPal } from './transport-stub';
import { VERIFIED, brokenAt } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const REFUND_0 = ['purchase_units', 0, 'payments', 'refunds', 0];
const capturedData = sessionData({ capture_id: 'CAP1', authorization_id: 'AUTH1', status: 'COMPLETED' });
const paths = (stub: ReturnType<typeof stubPayPal>) =>
  stub.apiRequests().map(({ method, url }) => `${method} ${new URL(url).pathname}`);
const refundOf = (data: Record<string, unknown>) =>
  createService().service.refundPayment({ amount: 3, data, context: { idempotency_key: 'refund_1' } });

const read = () =>
  new PayPalClient('id', 'secret', 'sandbox').request('get order', 'GET', '/v2/checkout/orders/X', {
    schema: z.unknown(),
  });
const withoutStatus = (body: object) => brokenAt(body, ['status']);

function orderWithRefund() {
  return brokenAt(order('COMPLETED', capturedPayments), ['purchase_units', 0, 'payments'], {
    ...capturedPayments,
    refunds: [recordedBody('authorize-capture-refund', 'get refund')],
  });
}

describe('a listed refund that lacks fields the refund lock does not need', () => {
  it('leaves a dispute hold without id out of the refunded amount', async () => {
    const disputed = brokenAt(recordedBody('dispute-hold', 'get order after dispute'), [...REFUND_0, 'id']);
    const stub = stubPayPal({ api: [json(disputed), json(recordedBody('authorize-capture-refund', 'refund'), 201)] });

    await refundOf(sessionData({ capture_id: 'CAP1', currency_code: 'GBP', amount: '50.00' }));

    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/payments/captures/CAP1/refund']);
  });

  it('counts a booked refund without currency', async () => {
    const listed = brokenAt(orderWithRefund(), [...REFUND_0, 'amount', 'currency_code']);
    const refundId = recordedBody<{ id: string }>('authorize-capture-refund', 'get refund').id;
    const stub = stubPayPal({ api: [json(listed), json(recordedBody('authorize-capture-refund', 'refund'), 201)] });

    await refundOf({ ...capturedData, paypal_refund_ids: [refundId] });

    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1', 'POST /v2/payments/captures/CAP1/refund']);
  });
});

describe('an error answer with details the client does not read', () => {
  const unknown = recordedReply('order-created', 'get order unknown');
  const unknownBody = recordedBody<{ details: unknown[] }>('order-created', 'get order unknown');

  it('keeps the issues of the other details when one detail is no object', async () => {
    stubPayPal({ api: [json(brokenAt(unknown.body, ['details'], ['text', ...unknownBody.details]), 404)] });

    const error: unknown = await read().catch((caught: unknown) => caught);

    expect({ unknown: isUnknownToPayPal(error), error }).toMatchObject({
      unknown: true,
      error: { paypalIssues: ['INVALID_RESOURCE_ID'] },
    });
  });

  it('names an issue that is no text', async () => {
    stubPayPal({ api: [json(brokenAt(unknown.body, ['details', 0, 'issue'], 7), 404)] });

    await expect(read()).rejects.toMatchObject({ message: stringMatching(/^PayPal get order failed: 404 7 /) });
  });

  it('names a debug id that is no text', async () => {
    stubPayPal({ api: [json(brokenAt(unknown.body, ['debug_id'], 15), 404)] });

    await expect(read()).rejects.toMatchObject({ message: stringMatching(/\(debug id 15\)$/) });
  });
});

describe('an order without status while the payment is authorized', () => {
  it('keeps an approved order without status pending', async () => {
    const stub = stubPayPal({ api: [json(withoutStatus(order('APPROVED')))] });

    const result = await createService().service.authorizePayment({ data: sessionData() });

    expect(result.status).toBe('pending');
    expect(paths(stub)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('takes the authorization from an authorize answer without status', async () => {
    const authorized = withoutStatus(order('COMPLETED', authorizedPayments));
    stubPayPal({ api: [json(order('APPROVED')), json(authorized, 201)] });

    const result = await createService().service.authorizePayment({ data: sessionData() });

    expect({ status: result.status, data: result.data?.['status'] }).toEqual({ status: 'authorized', data: undefined });
  });

  it('takes the capture from the order read after a refusal when the order has no status', async () => {
    const declined = recordedReply('order-created', 'authorize declined');
    stubPayPal({
      api: [
        json(order('APPROVED')),
        json(declined.body, declined.status),
        json(withoutStatus(order('COMPLETED', capturedPayments))),
      ],
    });

    const result = await createService().service.authorizePayment({ data: sessionData() });

    expect(result.status).toBe('captured');
  });

  it('retrieves an order without status', async () => {
    stubPayPal({ api: [json(withoutStatus(order('COMPLETED', capturedPayments)))] });

    const result = await createService().service.retrievePayment({ data: sessionData() });

    expect(result.data?.['status']).toBeUndefined();
  });

  it('reads the status of the capture of an order without status', async () => {
    stubPayPal({ api: [json(withoutStatus(order('COMPLETED', capturedPayments)))] });

    const result = await createService().service.getPaymentStatus({ data: sessionData() });

    expect(result.status).toBe('captured');
  });
});

describe('a signed webhook event whose fields have another type than PayPal sends', () => {
  it('fails the event before it reconciles anything', async () => {
    stubPayPal({ api: [json(VERIFIED)] });
    const { service, emitted, logged } = createService();
    const event = brokenAt(recordedEvent('PAYMENT.CAPTURE.REFUNDED'), ['resource', 'links'], 'up');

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

    expect({ result, emitted, logged }).toEqual({
      result: { action: PaymentActions.FAILED },
      emitted: [],
      logged: [stringMatching(/^\[paypal\] Webhook processing failed: /)],
    });
  });
});
