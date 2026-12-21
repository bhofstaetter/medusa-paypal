import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  createService,
  mockPayPal,
  order,
  sessionData,
  stringContaining,
  stringMatching,
} from '../_testing';
import { recordedOrder, recordedReply } from './recorded';
import { captureOf, errorBody } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const getOrder = (reply: { status?: number; body?: unknown }) => ({ 'GET /v2/checkout/orders/ORDER1': reply });
const alertOf = (logged: string[]): unknown => JSON.parse((logged[0] ?? '').replace('[paypal] ALERT delete ', ''));

describe('deletePayment', () => {
  const markedBeforePaymentRequest = sessionData({ payment_requested_at: '2026-12-17T20:00:00.000Z' });

  it.each([
    ['CREATED', 'PayPal refuses the credentials', { status: 401, body: errorBody('AUTHENTICATION_FAILURE') }],
    ['APPROVED', 'PayPal is down', { status: 503, body: errorBody('SERVICE_UNAVAILABLE') }],
  ])('deletes an unmarked %s session without asking PayPal, also when %s', async (status, _name, reply) => {
    const calls = mockPayPal(getOrder(reply));
    const { service, logged } = createService();
    const data = sessionData({ status });

    expect(await service.deletePayment({ data })).toEqual({ data });
    expect({ calls, logged }).toEqual({ calls: [], logged: [] });
  });

  // v0.3.0 cleared the mark with null after a check, and a capture whose answer was lost could land after it
  it('asks PayPal for a session whose mark an earlier version cleared', async () => {
    const calls = mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service } = createService();

    await expect(
      service.deletePayment({ data: sessionData({ status: 'APPROVED', payment_requested_at: null }) }),
    ).rejects.toThrow('PayPal get order failed: 503');
    expect(calls.length).toBeGreaterThan(0);
  });

  // Not PAYMENT_SESSION_ALREADY_PAID: Medusa's delete step skips this error and the workflow fails on the leftover session (integration-tests/checkout.held-session.test.ts)
  it('fails the deletion of a marked session with the error of PayPal when it cannot read the order', async () => {
    mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: markedBeforePaymentRequest })).rejects.toMatchObject({
      type: MedusaError.Types.UNEXPECTED_STATE,
      code: undefined,
      message: stringMatching(/^PayPal get order failed: 503 SERVICE_UNAVAILABLE/),
    });
    expect(logged).toEqual([]);
  });

  it('asks PayPal for an unmarked session whose PayPal order went past payment', async () => {
    const calls = mockPayPal(getOrder({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }));
    const { service } = createService();

    await expect(service.deletePayment({ data: sessionData({ status: 'COMPLETED' }) })).rejects.toThrow(
      'PayPal get order failed: 503',
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  it.each([
    ['CREATED', recordedOrder('CREATED')],
    ['PAYER_ACTION_REQUIRED', recordedOrder('PAYER_ACTION_REQUIRED')],
    ['APPROVED', order('APPROVED')],
  ])('does nothing for a %s order without authorization', async (_status, body) => {
    const calls = mockPayPal(getOrder({ body }));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: markedBeforePaymentRequest })).toEqual({
      data: markedBeforePaymentRequest,
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
    expect(logged).toEqual([]);
  });

  it('does nothing without a PayPal order id', async () => {
    const calls = mockPayPal({});
    const { service, logged } = createService();

    await service.deletePayment({ data: {} });

    expect(calls).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('voids an active authorization so it is not orphaned', async () => {
    const calls = mockPayPal({
      ...getOrder({ body: order('COMPLETED', authorizedPayments) }),
      'POST /v2/payments/authorizations/AUTH1/void': { status: 204 },
    });
    const { service, logged } = createService();

    await service.deletePayment({ data: markedBeforePaymentRequest });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/void',
    ]);
    expect(calls[1]?.headers['paypal-request-id']).toMatch(/^payses_1-void-[0-9a-f-]{36}$/);
    expect(logged).toEqual([stringContaining('Voided authorization AUTH1')]);
  });

  it.each(['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED'])(
    'refuses to delete the session and alerts when PayPal holds a %s capture',
    async (status) => {
      const payments = { ...authorizedPayments, captures: [captureOf(status)] };
      const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
      const { service, logged } = createService();

      // Medusa's delete step ends the workflow with this error only for the code PAYMENT_SESSION_ALREADY_PAID
      await expect(service.deletePayment({ data: markedBeforePaymentRequest })).rejects.toMatchObject({
        type: MedusaError.Types.NOT_ALLOWED,
        code: MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
        message: `PayPal order ORDER1 holds capture CAP1 (${status}); this payment cannot be replaced while PayPal holds the money; do not pay again`,
      });

      expect(calls).toHaveLength(1);
      expect(logged[0]).toMatch(/^\[paypal\] ALERT delete /);
      expect(alertOf(logged)).toEqual({
        session_id: 'payses_1',
        paypal_order_id: 'ORDER1',
        authorization_id: 'AUTH1',
        capture_id: 'CAP1',
      });
    },
  );

  it('refuses to delete the session and alerts while PayPal reviews the authorization', async () => {
    const payments = { authorizations: [authorizationAged('AUTH1', 0, 'PENDING')] };
    const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: markedBeforePaymentRequest })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      code: MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
      message:
        'PayPal order ORDER1 holds authorization AUTH1 (PENDING); this payment cannot be replaced while PayPal holds the money; do not pay again',
    });

    expect(calls).toHaveLength(1);
    expect(logged).toHaveLength(1);
    expect(alertOf(logged)).toEqual({ session_id: 'payses_1', paypal_order_id: 'ORDER1', authorization_id: 'AUTH1' });
  });

  it.each(['DENIED', 'VOIDED'])('deletes the session of a %s authorization without void or alert', async (status) => {
    const payments = { authorizations: [authorizationAged('AUTH1', 0, status)] };
    const calls = mockPayPal(getOrder({ body: order('COMPLETED', payments) }));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: markedBeforePaymentRequest })).toEqual({
      data: markedBeforePaymentRequest,
    });
    expect({ calls: calls.length, logged }).toEqual({ calls: 1, logged: [] });
  });

  it.each(['REFUNDED', 'DECLINED', 'FAILED'])('deletes the session of a %s capture', async (status) => {
    mockPayPal(getOrder({ body: order('COMPLETED', { captures: [captureOf(status)] }) }));
    const { service } = createService();

    expect(await service.deletePayment({ data: markedBeforePaymentRequest })).toEqual({
      data: markedBeforePaymentRequest,
    });
  });

  it('does not alert for a refunded capture', async () => {
    mockPayPal(getOrder({ body: order('COMPLETED', { captures: [captureOf('REFUNDED')] }) }));
    const { service, logged } = createService();

    await service.deletePayment({ data: markedBeforePaymentRequest });

    expect(logged).toEqual([]);
  });

  it('refuses to delete the session when PayPal cannot say whether it holds money', async () => {
    mockPayPal(getOrder({ status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }));
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: markedBeforePaymentRequest })).rejects.toThrow(
      'PayPal get order failed: 500 INTERNAL_SERVER_ERROR (debug id debug1)',
    );
    expect(logged).toEqual([]);
  });

  // An order the buyer never approved answers like this once PayPal has let it expire
  it('deletes the session of an order PayPal no longer knows', async () => {
    const calls = mockPayPal(getOrder(recordedReply('order-created', 'get order unknown')));
    const { service, logged } = createService();

    expect(await service.deletePayment({ data: markedBeforePaymentRequest })).toEqual({
      data: markedBeforePaymentRequest,
    });
    expect({ calls: calls.length, logged }).toEqual({ calls: 1, logged: [] });
  });

  // a proxy's 404 says nothing about the order; deleting the session could leave PayPal's money without one
  it('keeps the session when a 404 that is not from PayPal comes back', async () => {
    mockPayPal({});
    const proxied = globalThis.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/v2/checkout/orders/ORDER1')) return proxied(url, init);
      reads += 1;
      return new Response('<html>Not Found</html>', { status: 404 });
    });
    const { service, logged } = createService();

    await expect(service.deletePayment({ data: markedBeforePaymentRequest })).rejects.toThrow(
      'PayPal get order failed: 404 INVALID_JSON_RESPONSE',
    );
    expect({ reads, logged }).toEqual({ reads: 1, logged: [] });
  });

  it('alerts instead of throwing when the void fails', async () => {
    mockPayPal({
      ...getOrder({ body: order('COMPLETED', authorizedPayments) }),
      'POST /v2/payments/authorizations/AUTH1/void': recordedReply('void-authorization', 'void again'),
      'GET /v2/payments/authorizations/AUTH1': recordedReply('order-created', 'get order unknown'),
    });
    const { service, logged, emitted } = createService();

    await service.deletePayment({ data: markedBeforePaymentRequest });

    expect(alertOf(logged)).toMatchObject({ paypal_order_id: 'ORDER1' });
    expect(z.looseObject({ error: z.string() }).parse(alertOf(logged)).error).toContain('PayPal void failed: 422');
    expect(emitted).toEqual([]);
  });
});
