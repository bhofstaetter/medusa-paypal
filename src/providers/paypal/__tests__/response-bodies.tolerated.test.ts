import { BigNumber, PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorizedPayments, capturedPayments, createService, order, sessionData, stringMatching } from '../_testing';
import { PayPalClient, isUnknownToPayPal } from '../lib/paypal-client';
import { recordedBody, recordedEvent, recordedReply } from './recorded';
import { SIGNED_HEADERS, capturedData, orderWithRefund, paths } from './response-body-cases';
import { json, stubPayPal } from './transport-stub';
import { VERIFIED, brokenAt } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const REFUND_0 = ['purchase_units', 0, 'payments', 'refunds', 0];
const refundOf = (data: Record<string, unknown>) =>
  createService().service.refundPayment({ amount: 3, data, context: { idempotency_key: 'refund_1' } });

const read = () =>
  new PayPalClient('id', 'secret', 'sandbox').request('get order', 'GET', '/v2/checkout/orders/X', {
    schema: z.unknown(),
  });
const withoutStatus = (body: object) => brokenAt(body, ['status']);

const handleSigned = async (event: Record<string, unknown>, options: Parameters<typeof createService>[0] = {}) => {
  stubPayPal({ api: [json(VERIFIED)] });
  const { service, emitted, logged } = createService(options);
  const result = await service.getWebhookActionAndData({
    data: event,
    rawData: JSON.stringify(event),
    headers: SIGNED_HEADERS,
  });
  return { result, emitted, logged };
};
const capturedEvent = () => recordedEvent('PAYMENT.CAPTURE.COMPLETED');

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

  it.each([0, false])('names no debug id for the debug id %j', async (debugId) => {
    stubPayPal({ api: [json(brokenAt(unknown.body, ['debug_id'], debugId), 404)] });

    await expect(read()).rejects.toMatchObject({ message: stringMatching(/ INVALID_RESOURCE_ID$/) });
  });

  it.each(['', null])('keeps the debug id %j of the answer', async (debugId) => {
    stubPayPal({ api: [json(brokenAt(unknown.body, ['debug_id'], debugId), 404)] });

    await expect(read()).rejects.toMatchObject({ debugId });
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
    const pending = brokenAt(recordedEvent('PAYMENT.CAPTURE.REFUNDED'), ['resource', 'status'], 'PENDING');

    const outcome = await handleSigned(brokenAt(pending, ['resource', 'links'], 'up'));

    expect(outcome).toEqual({
      result: { action: PaymentActions.FAILED },
      emitted: [],
      logged: [stringMatching(/^\[paypal\] Webhook processing failed: /)],
    });
  });
});

describe('a signed webhook event whose fields have a JSON type the event handling does not depend on', () => {
  it('books a capture whose amount is a number', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'amount', 'value'], 10.5));

    expect(outcome).toEqual({
      result: { action: PaymentActions.SUCCESSFUL, data: { session_id: 'payses_1', amount: new BigNumber(10.5) } },
      emitted: [],
      logged: [],
    });
  });

  it('books a capture whose status is no text', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'status'], 1));

    expect(outcome.result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: 'payses_1', amount: new BigNumber('10.50') },
    });
  });

  it('names the session of a capture whose session id is a number', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'custom_id'], 7));

    expect(outcome.result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: '7', amount: new BigNumber('10.50') },
    });
  });

  it('names the session of a capture whose session id is a list as JavaScript reads it as text', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'custom_id'], ['payses_1']));

    expect(outcome.result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: 'payses_1', amount: new BigNumber('10.50') },
    });
  });

  it('reads the order of an approval for a deleted session whose order id is a list as JavaScript reads it as text', async () => {
    const approved = brokenAt(recordedEvent('CHECKOUT.ORDER.APPROVED'), ['resource', 'id'], ['ORDER1']);

    const outcome = await handleSigned(approved, { missingSessions: ['payses_1'] });

    expect(outcome.logged).toEqual([
      '[paypal] Webhook CHECKOUT.ORDER.APPROVED ignored: payment session payses_1 was deleted',
    ]);
  });

  it('ignores an event whose type is null', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['event_type'], null));

    expect(outcome).toEqual({ result: { action: PaymentActions.NOT_SUPPORTED }, emitted: [], logged: [] });
  });

  it('asks to reconcile no session and no PayPal id for a refund event whose resource is no object', async () => {
    const outcome = await handleSigned(brokenAt(recordedEvent('PAYMENT.CAPTURE.REFUNDED'), ['resource'], 'refund'));

    expect(outcome).toEqual({
      result: { action: PaymentActions.NOT_SUPPORTED },
      emitted: [{ name: 'paypal.reconcile-session', data: { session_ids: [], paypal_ids: [] } }],
      logged: [],
    });
  });

  it('leaves out of the reconcile request a PayPal id that is a number', async () => {
    const pending = brokenAt(recordedEvent('PAYMENT.CAPTURE.REFUNDED'), ['resource', 'status'], 'PENDING');
    const refunded = brokenAt(brokenAt(pending, ['resource', 'id'], 5), ['resource', 'links'], []);

    const outcome = await handleSigned(refunded);

    expect(outcome.emitted).toEqual([{ name: 'paypal.reconcile-session', data: { session_ids: [], paypal_ids: [] } }]);
  });

  it('alerts with the raw values of a denied capture whose id is no text and whose amount is no object', async () => {
    const denied = brokenAt(recordedEvent('PAYMENT.CAPTURE.DENIED'), ['resource', 'id'], true);

    const outcome = await handleSigned(brokenAt(denied, ['resource', 'amount'], 'x'));

    expect(outcome.emitted.find(({ name }) => name === 'paypal.alert')?.data).toMatchObject({
      reference: true,
      ids: { resource_id: true },
      amount: 'x',
    });
  });

  it('books a capture whose amount value is a Medusa raw amount', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'amount', 'value'], { value: '10.50' }));

    expect(outcome.result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: 'payses_1', amount: new BigNumber({ value: '10.50' }) },
    });
  });

  it('reads the order of an approval without order id for a deleted session as holding money', async () => {
    const approved = brokenAt(recordedEvent('CHECKOUT.ORDER.APPROVED'), ['resource', 'id'], null);

    const outcome = await handleSigned(approved, { missingSessions: ['payses_1'] });

    expect(outcome).toEqual({
      result: { action: PaymentActions.NOT_SUPPORTED },
      emitted: [],
      logged: ['[paypal] ALERT deleted-session undefined'],
    });
  });

  it('books a capture whose links are no list', async () => {
    const outcome = await handleSigned(brokenAt(capturedEvent(), ['resource', 'links'], 'up'));

    expect(outcome.result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: 'payses_1', amount: new BigNumber('10.50') },
    });
  });

  it('reads the first purchase unit of an approval whose units are keyed by index', async () => {
    const approved = recordedEvent('CHECKOUT.ORDER.APPROVED');
    const units = recordedEvent('CHECKOUT.ORDER.APPROVED').resource['purchase_units'];

    const outcome = await handleSigned(
      brokenAt(
        approved,
        ['resource', 'purchase_units'],
        Object.fromEntries((Array.isArray(units) ? units : []).map((unit, index) => [index, unit])),
      ),
    );

    expect(outcome.result).toEqual({
      action: PaymentActions.AUTHORIZED,
      data: { session_id: 'payses_1', amount: new BigNumber('10.50') },
    });
  });
});
