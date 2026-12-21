import { errorHandler } from '@medusajs/framework/http';
import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  capturedOrderRoute,
  createService,
  mockPayPal,
  objectContaining,
  order,
  sessionData,
  stringContaining,
} from '../_testing';
import { PayPalClient } from '../client';
import { recordedBody, recordedEvent, recordedReply } from './recorded';
import { errorBody, VERIFIED } from './unrecordable';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body?: string; headers?: Record<string, string> } | 'network-error';

function stubPayPal(...replies: Reply[]) {
  const apiCalls: { method: string; authorization: string }[] = [];
  let tokens = 0;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/oauth2/token')) {
      tokens += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ ...recordedBody('order-created', 'token'), access_token: `token-${tokens}` })),
      );
    }
    apiCalls.push({
      method: init.method ?? 'GET',
      authorization: new Headers(init.headers).get('authorization') ?? '',
    });
    const reply = replies[apiCalls.length - 1] ?? { status: 200, body: '{}' };
    if (reply === 'network-error') {
      return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'fetch failed'));
    }
    return Promise.resolve(
      new Response(reply.body, {
        status: reply.status ?? 200,
        ...(reply.headers === undefined ? {} : { headers: reply.headers }),
      }),
    );
  });
  return apiCalls;
}

// The recorded answers as stubPayPal sends them
const recordedStub = (name: string, step: string) => ({
  status: recordedReply(name, step).status,
  body: JSON.stringify(recordedBody(name, step)),
});
const serverError = recordedStub('order-created', 'authorize server error');
const okOrder = { body: JSON.stringify(order('CREATED')) };
const retrieve = () => createService().service.retrievePayment({ data: sessionData() });
const update = () => createService().service.updatePayment({ data: sessionData(), amount: 20, currency_code: 'eur' });
const refund = () =>
  createService().service.refundPayment({
    data: sessionData({ capture_id: 'CAP1' }),
    amount: 5,
    context: { idempotency_key: 'k1' },
  });

describe('token refresh', () => {
  it('fetches a new token and repeats the call once after a 401', async () => {
    const calls = stubPayPal({ status: 401, body: JSON.stringify(errorBody('AUTHENTICATION_FAILURE')) }, okOrder);

    await expect(retrieve()).resolves.toMatchObject({ data: { paypal_order_id: 'ORDER1' } });
    expect(calls.map((call) => call.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
  });

  it('fails on a second 401', async () => {
    const calls = stubPayPal({ status: 401 }, { status: 401 }, okOrder);

    await expect(retrieve()).rejects.toMatchObject({ httpStatus: 401 });
    expect(calls).toHaveLength(2);
  });
});

const client = () => new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 8000, retries: 0, budgetMs: 8000 });

describe('authenticate', () => {
  it('fetches a new token even with one cached, and the next call uses it', async () => {
    const calls = stubPayPal(okOrder, okOrder);
    const paypal = client();
    await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

    await paypal.authenticate();
    await paypal.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

    expect(calls.map((call) => call.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
  });

  it('fails with PayPal’s refusal of the credentials, which the token endpoint names in error instead of name', async () => {
    const { status, body, headers } = recordedReply('order-created', 'token wrong secret');
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(body, { status, headers })));

    await expect(client().authenticate()).rejects.toThrow(
      'PayPal authentication failed: 401 invalid_client (debug id debug2)',
    );
  });
});

describe('path ids', () => {
  it('rejects an order id with an invalid format without sending a request', async () => {
    const calls = stubPayPal(okOrder);
    const { service } = createService();

    await expect(
      service.retrievePayment({ data: sessionData({ paypal_order_id: '../ORDER1' }) }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects a capture id with an invalid format without sending a request', async () => {
    const calls = stubPayPal({});
    const { service } = createService();

    await expect(
      service.refundPayment({
        data: sessionData({ capture_id: 'CAP1/../x' }),
        amount: 5,
        context: { idempotency_key: 'k1' },
      }),
    ).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA });
    expect(calls).toHaveLength(0);
  });

  it('rejects an authorization id with an invalid format without sending a request', async () => {
    const calls = stubPayPal({
      body: JSON.stringify(order('COMPLETED', { authorizations: [authorizationAged('AUTH1?x=1', 0)] })),
    });
    const { service } = createService();

    await expect(service.capturePayment({ data: sessionData() })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
    });
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });
});

describe('response parsing', () => {
  it('reports an HTML success page as an invalid response', async () => {
    stubPayPal({ body: '<html>proxy</html>' });

    await expect(retrieve()).rejects.toMatchObject({ message: stringContaining('INVALID_JSON_RESPONSE') });
  });

  it('reports an HTML error page with its status', async () => {
    stubPayPal({ status: 403, body: '<html>denied</html>' });

    await expect(retrieve()).rejects.toMatchObject({ httpStatus: 403, paypalIssues: ['INVALID_JSON_RESPONSE'] });
  });
});

describe('retries', () => {
  it('retries a GET on 5xx with exponential backoff', async () => {
    const calls = stubPayPal({ status: 503 }, { status: 502 }, okOrder);
    const result = retrieve();

    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ data: { paypal_order_id: 'ORDER1' } });
    expect(calls).toHaveLength(3);
  });

  it('gives up after two retries', async () => {
    const calls = stubPayPal(serverError, serverError, serverError, okOrder);
    const result = retrieve().catch((error: unknown) => error);

    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ httpStatus: 500 });
    expect(calls).toHaveLength(3);
  });

  it('respects Retry-After on 429 and caps it', async () => {
    const calls = stubPayPal(
      { status: 429, headers: { 'Retry-After': '3' } },
      { status: 429, headers: { 'Retry-After': '3600' } },
      okOrder,
    );
    const result = new PayPalClient('id', 'secret', 'sandbox').request(
      'get order',
      'GET',
      '/v2/checkout/orders/ORDER1',
      { schema: z.unknown() },
    );

    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ id: 'ORDER1' });
  });

  it.each([
    ['retries', '4', { data: objectContaining({ paypal_order_id: 'ORDER1' }) }, 3],
    ['gives up', '5', { httpStatus: 429 }, 2],
  ])(
    '%s a provider read at 3 s of its 8 s budget when the next wait is %s s',
    async (_name, secondWait, outcome, requests) => {
      const calls = stubPayPal(
        { status: 429, headers: { 'Retry-After': '3' } },
        { status: 429, headers: { 'Retry-After': secondWait } },
        okOrder,
      );
      const result = retrieve().catch((error: unknown) => error);

      await vi.runAllTimersAsync();
      expect({ result: await result, calls: calls.length }).toEqual({
        result: objectContaining(outcome),
        calls: requests,
      });
    },
  );

  it('retries a POST with a request id after a network error', async () => {
    const calls = stubPayPal(okOrder, 'network-error', recordedStub('authorize-capture-refund', 'refund'));
    const result = refund();

    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ data: { capture_id: 'CAP1' } });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  });

  it('retries the webhook signature check', async () => {
    const calls = stubPayPal({ status: 503 }, { body: JSON.stringify(VERIFIED) });
    const { service } = createService();
    const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');

    const result = service.getWebhookActionAndData({
      data: event,
      rawData: JSON.stringify(event),
      headers: {
        'paypal-auth-algo': 'a',
        'paypal-cert-url': 'c',
        'paypal-transmission-id': 't',
        'paypal-transmission-sig': 's',
        'paypal-transmission-time': 'x',
      },
    });

    await vi.runAllTimersAsync();
    expect({ action: (await result).action, calls: calls.length }).toEqual({
      action: PaymentActions.SUCCESSFUL,
      calls: 2,
    });
  });

  it('retries a refund while PayPal still processes the previous request', async () => {
    let attempts = 0;
    const calls = mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': () => {
        attempts += 1;
        return attempts === 1
          ? recordedReply('order-created', 'authorize in progress')
          : { status: 201, body: recordedBody('authorize-capture-refund', 'refund') };
      },
    });
    const result = refund();

    await vi.runAllTimersAsync();
    expect({
      refundIds: (await result).data?.['paypal_refund_ids'],
      refundRequests: calls.filter((call) => call.method === 'POST').length,
    }).toEqual({ refundIds: ['REF1'], refundRequests: 2 });
  });

  it('does not retry a refund on another conflict', async () => {
    const calls = mockPayPal({
      ...capturedOrderRoute(),
      'POST /v2/payments/captures/CAP1/refund': { status: 409, body: errorBody('RESOURCE_CONFLICT') },
    });

    await expect(refund()).rejects.toMatchObject({ httpStatus: 409 });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('does not retry a PATCH', async () => {
    const calls = stubPayPal(okOrder, { status: 503 }, okOrder);

    await expect(update()).rejects.toMatchObject({ httpStatus: 503 });
    expect(calls.map((call) => call.method)).toEqual(['GET', 'PATCH']);
  });

  it('does not retry a 4xx', async () => {
    const calls = stubPayPal(recordedStub('order-created', 'authorize unapproved'), okOrder);

    await expect(retrieve()).rejects.toMatchObject({ httpStatus: 422 });
    expect(calls).toHaveLength(1);
  });
});

describe('Medusa error handler', () => {
  it('answers a PayPal error with JSON carrying the PayPal message and debug id', async () => {
    stubPayPal(recordedStub('order-created', 'authorize declined'));
    const error = await retrieve().catch((caught: unknown) => caught);
    const response: { status?: number; body?: unknown } = {};
    const res = {
      status(status: number) {
        response.status = status;
        return this;
      },
      json(body: unknown) {
        response.body = body;
      },
    };
    const logger = { error: () => undefined, info: () => undefined };
    const req = { scope: { resolve: () => logger } };

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
    const handle = errorHandler() as unknown as (err: unknown, req: object, res: object, next: () => void) => void;
    expect(() => handle(error, req, res, () => undefined)).not.toThrow();

    expect(response).toMatchObject({
      status: 500,
      body: {
        type: MedusaError.Types.UNEXPECTED_STATE,
        message: stringContaining('INSTRUMENT_DECLINED (debug id debug6)'),
      },
    });
  });
});

describe('debug id', () => {
  it('takes the PayPal-Debug-Id header', async () => {
    stubPayPal({ ...recordedStub('order-created', 'authorize declined'), headers: { 'PayPal-Debug-Id': 'abc123' } });

    await expect(retrieve()).rejects.toMatchObject({
      debugId: 'abc123',
      message: stringContaining('debug id abc123'),
    });
  });

  it('falls back to debug_id of the error body', async () => {
    stubPayPal({
      status: 422,
      body: JSON.stringify({ ...recordedBody('order-created', 'authorize declined'), debug_id: 'body456' }),
    });

    await expect(retrieve()).rejects.toMatchObject({ debugId: 'body456' });
  });
});
