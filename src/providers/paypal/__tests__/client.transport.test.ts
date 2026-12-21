import type { IEventBusModuleService, Logger } from '@medusajs/framework/types';
import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { authorizedPayments, createService, order, sessionData } from '../_testing';
import { DELETE_LIMITS } from '../call-budgets';
import { PayPalClient, isUnknownToPayPal } from '../client';
import { PayPalProviderService } from '../lib/service';
import { recordedBody, recordedEvent, recordedOrder, recordedReply } from './recorded';
import { errorBody, VERIFIED } from './unrecordable';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined };
type ApiReply = Response | (() => Promise<Response>) | 'network-error';

const recordedToken = recordedBody<{ expires_in: number }>('order-created', 'token');
const TOKEN_LIFETIME_S = recordedToken.expires_in;
const EXPIRY_MARGIN_MS = 60_000;

function stubPayPal(options: { token?: () => Response; api?: ApiReply[] } = {}) {
  const seen: Seen[] = [];
  let tokens = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    seen.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === 'string' ? init.body : undefined,
    });
    if (url.endsWith('/v1/oauth2/token')) {
      tokens += 1;
      return options.token?.() ?? new Response(JSON.stringify({ ...recordedToken, access_token: `token-${tokens}` }));
    }
    const reply = options.api?.[seen.filter((entry) => !entry.url.endsWith('/v1/oauth2/token')).length - 1];
    if (reply === 'network-error') {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'fetch failed');
    }
    return typeof reply === 'function'
      ? reply()
      : (reply ?? new Response(JSON.stringify(recordedOrder('PAYER_ACTION_REQUIRED'))));
  });
  return {
    seen,
    tokenRequests: () => seen.filter((entry) => entry.url.endsWith('/v1/oauth2/token')),
    apiRequests: () => seen.filter((entry) => !entry.url.endsWith('/v1/oauth2/token')),
  };
}

const priceChange = { data: sessionData(), amount: 20, currency_code: 'eur' };
const retrieve = () => createService().service.retrievePayment({ data: sessionData() });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const declined = recordedBody<Record<string, unknown>>('order-created', 'authorize declined');
const notFound = recordedBody<Record<string, unknown>>('order-created', 'get order unknown');
const serverError = recordedBody('order-created', 'authorize server error');
const failureOf = async (reply: ApiReply) => {
  stubPayPal({ api: [reply, reply, reply] });
  const result = retrieve().catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  return result;
};

describe('access token', () => {
  it('requests a client-credentials token with basic authentication', async () => {
    const { tokenRequests } = stubPayPal();

    await retrieve();

    expect(tokenRequests()).toEqual([
      {
        url: 'https://api-m.sandbox.paypal.com/v1/oauth2/token',
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from('id:secret').toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      },
    ]);
  });

  it('reuses the token until one minute before it expires', async () => {
    const { tokenRequests } = stubPayPal();
    const { service } = createService();
    const call = () => service.retrievePayment({ data: sessionData() });

    await call();
    await vi.advanceTimersByTimeAsync(TOKEN_LIFETIME_S * 1000 - EXPIRY_MARGIN_MS - 1);
    await call();
    expect(tokenRequests()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await call();
    expect(tokenRequests()).toHaveLength(2);
  });

  it('sends the token with the API request', async () => {
    const { apiRequests } = stubPayPal();

    await retrieve();

    expect(apiRequests()[0]?.headers).toMatchObject({
      authorization: 'Bearer token-1',
      'content-type': 'application/json',
    });
  });

  it('names the authentication when PayPal refuses the credentials', async () => {
    const refused = recordedReply('order-created', 'token wrong secret');
    stubPayPal({ token: () => json(refused.body, refused.status) });

    // OAuth errors name themselves in "error", not in "name" like the REST API's
    await expect(retrieve()).rejects.toThrow('PayPal authentication failed: 401 invalid_client');
  });

  it('names the authentication when the token answer is not JSON', async () => {
    stubPayPal({ token: () => new Response('<html>') });

    await expect(retrieve()).rejects.toThrow('PayPal authentication failed: 200 INVALID_JSON_RESPONSE');
  });
});

describe('environment', () => {
  it('talks to the production API in production', async () => {
    const { seen } = stubPayPal();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only the logger methods used by the service
    const logger = {
      error: vi.fn<() => void>(),
      warn: vi.fn<() => void>(),
      info: vi.fn<() => void>(),
    } as unknown as Logger;
    const service = new PayPalProviderService(
      {
        logger,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this test neither emits nor looks up sessions
        event_bus: {} as IEventBusModuleService,
        paymentSessionService: { list: () => Promise.resolve([]), update: () => Promise.resolve({}) },
      },
      { client_id: 'id', client_secret: 'secret', webhook_id: 'WH1', environment: 'production' },
    );

    await service.retrievePayment({ data: sessionData() });

    expect(seen.map((entry) => entry.url)).toEqual([
      'https://api-m.paypal.com/v1/oauth2/token',
      'https://api-m.paypal.com/v2/checkout/orders/ORDER1',
    ]);
  });
});

const unreadable = () =>
  Promise.resolve(
    Object.assign(new Response('', { status: 500 }), {
      text: () => Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'stream broke')),
    }),
  );

describe('error reports', () => {
  it('lists all issues of the error details', async () => {
    // Deliberately synthetic details: one without an issue between two issues
    const error = await failureOf(
      json({ ...declined, details: [{ issue: 'A_ISSUE' }, {}, { issue: 'B_ISSUE' }] }, 422),
    );

    expect(error).toMatchObject({
      message: 'PayPal get order failed: 422 A_ISSUE, B_ISSUE (debug id debug6)',
      paypalIssues: ['A_ISSUE', 'B_ISSUE'],
    });
  });

  it('falls back to the error name and then to UNKNOWN', async () => {
    const named = await failureOf(json({ ...notFound, details: [{}] }, 404));
    const unnamed = await failureOf(json({}, 404));

    expect([named, unnamed]).toMatchObject([
      { message: 'PayPal get order failed: 404 RESOURCE_NOT_FOUND (debug id debug15)' },
      { message: 'PayPal get order failed: 404 UNKNOWN' },
    ]);
  });

  it('adds the debug id only when there is one', async () => {
    const { debug_id: _debugId, ...unidentified } = notFound;
    const withId = await failureOf(json({ ...notFound, debug_id: 'body1' }, 404));
    const withoutId = await failureOf(json(unidentified, 404));

    expect([withId, withoutId]).toMatchObject([
      { message: 'PayPal get order failed: 404 INVALID_RESOURCE_ID (debug id body1)' },
      { message: 'PayPal get order failed: 404 INVALID_RESOURCE_ID' },
    ]);
  });

  it('keeps the debug id of an unparsable success answer', async () => {
    const error = await failureOf(new Response('<html>', { headers: { 'PayPal-Debug-Id': 'dbg1' } }));

    expect(error).toMatchObject({
      message: 'PayPal get order failed: 200 INVALID_JSON_RESPONSE (debug id dbg1)',
      debugId: 'dbg1',
    });
  });

  it('keeps the debug id of an unparsable error answer', async () => {
    const error = await failureOf(new Response('<html>', { status: 404, headers: { 'PayPal-Debug-Id': 'dbg2' } }));

    expect(error).toMatchObject({ message: 'PayPal get order failed: 404 INVALID_JSON_RESPONSE (debug id dbg2)' });
  });

  // Deleting a payment collection unlinks it on this answer alone, so only PayPal's own answer counts, not a proxy's 404
  it('takes only PayPal answering that it does not know the order as an unknown order', async () => {
    const unknown = await failureOf(json(notFound, 404));
    const fromProxy = await failureOf(new Response('<html>', { status: 404 }));
    const otherJson = await failureOf(json({ error: 'not found' }, 404));

    expect([unknown, fromProxy, otherJson].map(isUnknownToPayPal)).toEqual([true, false, false]);
  });

  it('takes only the status 404 of an error of PayPal as an unknown order', async () => {
    const wrongStatus = await failureOf(json(notFound, 400));
    const lookalike = { httpStatus: 404, hasIssue: () => true };

    expect(wrongStatus).toMatchObject({ httpStatus: 400, paypalIssues: ['INVALID_RESOURCE_ID'] });
    expect([wrongStatus, lookalike].map(isUnknownToPayPal)).toEqual([false, false]);
  });

  it('takes the issue RESOURCE_NOT_FOUND of a 404 as an unknown order too', async () => {
    const byResource = await failureOf(json({ ...notFound, details: [{ issue: 'RESOURCE_NOT_FOUND' }] }, 404));

    expect(isUnknownToPayPal(byResource)).toBe(true);
  });

  it('reports a lost connection as NETWORK_ERROR after retrying', async () => {
    const { apiRequests } = stubPayPal({ api: ['network-error', 'network-error', 'network-error'] });
    const result = retrieve().catch((error: unknown) => error);

    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ message: 'PayPal get order failed: 0 NETWORK_ERROR', httpStatus: 0 });
    expect(apiRequests()).toHaveLength(3);
  });

  it('passes on a failure while reading an error answer', async () => {
    expect(await failureOf(unreadable)).toMatchObject({ message: 'stream broke' });
  });
});

describe('retries', () => {
  it.each([
    [
      'a POST without request id',
      () => new PayPalClient('id', 'secret', 'sandbox').request('create order', 'POST', '/v2/checkout/orders', {}),
    ],
    ['a PATCH', () => createService().service.updatePayment(priceChange)],
  ])('does not repeat %s after a server error', async (name, send) => {
    const getFirst = name === 'a PATCH' ? [json(recordedOrder('PAYER_ACTION_REQUIRED'))] : [];
    const { apiRequests } = stubPayPal({
      api: [...getFirst, json(serverError, 500), json({}), json({})],
    });
    const done = send().catch((error: unknown) => error);

    await vi.runAllTimersAsync();
    await done;

    expect(apiRequests()).toHaveLength(1 + getFirst.length);
  });

  it('asks only once with a client limited to no retries', async () => {
    const { apiRequests } = stubPayPal({ api: [json(serverError, 500), json({})] });
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 1000, retries: 0 });

    const result = await client
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1')
      .catch((error: unknown) => error);

    expect({ result, requests: apiRequests().length }).toEqual({
      result: expect.objectContaining({ httpStatus: 500 }),
      requests: 1,
    });
  });

  it('gives up after the timeout of a limited client', async () => {
    vi.useRealTimers();
    vi.stubGlobal(
      'fetch',
      async (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation timed out.', 'TimeoutError')),
          ),
        ),
    );
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 20, retries: 0 });

    const result = await client
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1')
      .catch((error: unknown) => error);

    expect(result).toMatchObject({ message: 'PayPal authentication failed: 0 NETWORK_ERROR' });
  });
});

const token = () => json(recordedToken);

function payPalAnsweringOnly(replies: Response[]) {
  vi.stubGlobal(
    'fetch',
    async (_url: string, init: RequestInit) =>
      replies.shift() ??
      new Promise((_resolve, reject) =>
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation timed out.', 'TimeoutError')),
        ),
      ),
  );
}

describe('call budget', () => {
  const BUDGET_MS = 100;
  const budgeted = () =>
    new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 2000, retries: 2, budgetMs: BUDGET_MS });

  it.each([
    ['the token request', () => []],
    ['the API request', () => [token()]],
    ['the request sent again after a 401', () => [token(), json(errorBody('AUTHENTICATION_FAILURE'), 401), token()]],
  ])('ends the call within its budget when PayPal does not answer %s', async (_name, replies) => {
    vi.useRealTimers();
    payPalAnsweringOnly(replies());
    const started = Date.now();

    const result = await budgeted()
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1')
      .catch((error: unknown) => error);

    expect({ result, withinBudget: Date.now() - started < BUDGET_MS + 400 }).toEqual({
      result: expect.objectContaining({ paypalIssues: ['NETWORK_ERROR'] }),
      withinBudget: true,
    });
  });

  it('ends authenticate within its budget when PayPal does not answer the token request', async () => {
    vi.useRealTimers();
    payPalAnsweringOnly([]);
    const started = Date.now();

    const result = await budgeted()
      .authenticate()
      .catch((error: unknown) => error);

    expect({ result, withinBudget: Date.now() - started < BUDGET_MS + 400 }).toEqual({
      result: expect.objectContaining({ paypalIssues: ['NETWORK_ERROR'] }),
      withinBudget: true,
    });
  });

  it.each([
    ['skips a retry that would have less than 1 s of the budget left after the wait', 1999, { httpStatus: 503 }, 1],
    ['retries when 1 s of the budget is left after the wait', 2000, { id: 'ORDER1' }, 2],
  ])('%s', async (_name, budgetMs, outcome, requests) => {
    const { apiRequests } = stubPayPal({ api: [json(errorBody('SERVICE_UNAVAILABLE'), 503, { 'Retry-After': '1' })] });
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 30_000, retries: 2, budgetMs });

    const result = client.request('get order', 'GET', '/v2/checkout/orders/ORDER1').catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, requests: apiRequests().length }).toEqual({
      result: expect.objectContaining(outcome),
      requests,
    });
  });

  it('sends nothing once the budget is used up', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      sent.push(url);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return token();
    });
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 30_000, retries: 2, budgetMs: 1000 });

    const result = client
      .request('authorize order', 'POST', '/v2/checkout/orders/ORDER1/capture', { requestId: 'payses_1-capture-order' })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, sent }).toEqual({
      result: expect.objectContaining({ paypalIssues: ['CALL_BUDGET_EXHAUSTED'] }),
      sent: ['https://api-m.sandbox.paypal.com/v1/oauth2/token'],
    });
  });

  it('does not fetch a new token for a 401 that arrives exactly when the budget ends', async () => {
    const { tokenRequests } = stubPayPal({
      api: [
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return json(errorBody('AUTHENTICATION_FAILURE'), 401);
        },
      ],
    });
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 30_000, retries: 2, budgetMs: 1000 });

    const result = client.request('get order', 'GET', '/v2/checkout/orders/ORDER1').catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, tokens: tokenRequests().length }).toEqual({
      result: expect.objectContaining({ httpStatus: 401 }),
      tokens: 1,
    });
  });

  it.each([
    ['retries', 25_000, 2],
    ['does not retry', 25_001, 1],
  ])(
    '%s the authorization POST of the provider when 1 s of its 36 s budget is left after the wait',
    async (_name, latencyMs, posts) => {
      const slowRefusal = async () => {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
        return json(errorBody('SERVICE_UNAVAILABLE'), 503, { 'Retry-After': '10' });
      };
      const { apiRequests } = stubPayPal({
        api: [json(order('APPROVED')), slowRefusal, json(order('COMPLETED', authorizedPayments))],
      });

      const result = createService()
        .service.authorizePayment({ data: sessionData() })
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      await result;

      expect(apiRequests().filter((request) => request.method === 'POST')).toHaveLength(posts);
    },
  );
});

const refundOf = (captureId: string) =>
  createService().service.refundPayment({
    data: sessionData({ capture_id: captureId }),
    amount: 5,
    context: { idempotency_key: 'k1' },
  });

describe('path ids', () => {
  it.each([
    ['an order id with a suffix', { paypal_order_id: 'ORDER1/x' }, 'PayPal order id has an invalid format'],
    ['an order id of 37 characters', { paypal_order_id: 'A'.repeat(37) }, 'PayPal order id has an invalid format'],
  ])('refuses %s', async (_name, override, message) => {
    const { seen } = stubPayPal();
    const { service } = createService();

    await expect(service.retrievePayment({ data: sessionData(override) })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message,
    });
    expect(seen).toEqual([]);
  });

  it('accepts an order id of 36 characters', async () => {
    const { apiRequests } = stubPayPal();
    const { service } = createService();

    await service.retrievePayment({ data: sessionData({ paypal_order_id: 'A'.repeat(36) }) });

    expect(apiRequests()[0]?.url).toBe(`https://api-m.sandbox.paypal.com/v2/checkout/orders/${'A'.repeat(36)}`);
  });

  it('accepts a payment id of 64 characters', async () => {
    const { apiRequests } = stubPayPal({
      api: [json(order('COMPLETED')), json(recordedBody('authorize-capture-refund', 'refund'))],
    });

    await refundOf('A'.repeat(64));

    expect(apiRequests()[1]?.url).toBe(
      `https://api-m.sandbox.paypal.com/v2/payments/captures/${'A'.repeat(64)}/refund`,
    );
  });

  it('refuses a payment id of 65 characters', async () => {
    const { seen } = stubPayPal();

    await expect(refundOf('A'.repeat(65))).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment id has an invalid format',
    });
    expect(seen).toEqual([]);
  });
});

const abortTimeouts = () => {
  const timeouts: number[] = [];
  // oxlint-disable-next-line vitest/no-restricted-vi-methods -- Uhr: Zeitlimit des ausgehenden PayPal-Requests (AbortSignal.timeout)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return timeouts;
};
const unavailable = (retryAfter: string) => () =>
  json(errorBody('SERVICE_UNAVAILABLE'), 503, { 'Retry-After': retryAfter });
describe('call limits of the provider clients', () => {
  const event = recordedEvent('PAYMENT.CAPTURE.COMPLETED');
  const signedWebhook = () =>
    createService().service.getWebhookActionAndData({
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

  it.each([
    ['retries when 1 s of the 8 s budget is left after the wait', '7', 2],
    ['does not retry when less than 1 s of the 8 s budget is left after the wait', '8', 1],
  ])('the standard client %s', async (_name, retryAfter, requests) => {
    const { apiRequests } = stubPayPal({
      api: [unavailable(retryAfter)(), json(recordedOrder('PAYER_ACTION_REQUIRED'))],
    });

    const done = retrieve().catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    await done;

    expect(apiRequests()).toHaveLength(requests);
  });

  it('the standard client asks three times before giving up', async () => {
    const { apiRequests } = stubPayPal({ api: Array.from({ length: 5 }, unavailable('0')) });

    const done = retrieve().catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    await done;

    expect(apiRequests()).toHaveLength(3);
  });

  it('the standard client limits each request to 8 s', async () => {
    const timeouts = abortTimeouts();
    stubPayPal();

    await retrieve();

    expect(timeouts).toEqual([8000, 8000]);
  });

  it('the webhook client retries after a wait longer than the 8 s of the standard client', async () => {
    const timeouts = abortTimeouts();
    const { apiRequests } = stubPayPal({ api: [unavailable('9')(), json(VERIFIED)] });

    const result = signedWebhook();
    await vi.runAllTimersAsync();

    expect({ action: (await result).action, requests: apiRequests().length, timeouts }).toEqual({
      action: PaymentActions.SUCCESSFUL,
      requests: 2,
      timeouts: [30_000, 30_000, 30_000],
    });
  });

  // Medusa retries a failed webhook three times; one attempt must not hold its event worker for minutes
  it.each([
    ['retries', 49_000, 2],
    ['does not retry', 49_001, 1],
  ])('the webhook client %s when 1 s of its 60 s budget is left after the wait', async (_name, latencyMs, requests) => {
    const slowRefusal = async () => {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
      return unavailable('10')();
    };
    const { apiRequests } = stubPayPal({ api: [slowRefusal, json(VERIFIED)] });

    const result = signedWebhook().catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    await result;

    expect(apiRequests()).toHaveLength(requests);
  });

  // Medusa deletes old sessions under a cart lock that expires after 10 s (create-payment-sessions and the cart
  // workflows, core-flows 2.24.1); past it a completion could charge the session deletePayment found unpaid
  it.each([
    ['', 0],
    [', after a token that took its whole timeout', 1],
  ])(
    'the client of deletePayment reads the order, voids and checks the void within 10 s%s',
    async (_name, slowToken) => {
      // the rest of the 10 s is left for Medusa's own steps under the same lock
      expect(3 * DELETE_LIMITS.budgetMs + 2500).toBeLessThanOrEqual(10_000);
      let timeoutMs = 0;
      // oxlint-disable-next-line vitest/no-restricted-vi-methods -- Uhr: Zeitlimit des ausgehenden PayPal-Requests (AbortSignal.timeout)
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        timeoutMs = ms;
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      // PayPal answers the order read just before its timeout, and then neither the void nor the check after it
      const requested: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        requested.push(url);
        if (url.endsWith('/v1/oauth2/token')) {
          await new Promise((resolve) => setTimeout(resolve, slowToken * (timeoutMs - 1)));
          return json(recordedToken);
        }
        if (url.endsWith('/v2/checkout/orders/ORDER1')) {
          await new Promise((resolve) => setTimeout(resolve, timeoutMs - 1));
          return json(order('COMPLETED', authorizedPayments));
        }
        return new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      });
      const { service } = createService();
      const started = Date.now();

      const deleted = service.deletePayment({ data: sessionData({ status: 'COMPLETED' }) }).catch(() => undefined);
      await vi.runAllTimersAsync();
      await deleted;

      expect(Date.now() - started).toBeLessThanOrEqual(3 * DELETE_LIMITS.budgetMs);
      expect(requested.some((url) => url.endsWith('/v2/payments/authorizations/AUTH1/void'))).toBe(true);
    },
  );
});
