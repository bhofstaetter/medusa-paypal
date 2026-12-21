import { z } from '@medusajs/framework/zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizedPayments, createService, objectContaining, order, sessionData } from '../_testing';
import { PayPalClient } from '../client';
import { recordedBody, recordedOrder } from './recorded';
import { json, stubPayPal, token } from './transport-stub';
import { errorBody } from './unrecordable';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const priceChange = { data: sessionData(), amount: 20, currency_code: 'eur' };

const serverError = recordedBody('order-created', 'authorize server error');

describe('retries', () => {
  it.each([
    [
      'a POST without request id',
      () =>
        new PayPalClient('id', 'secret', 'sandbox').request('create order', 'POST', '/v2/checkout/orders', {
          schema: z.unknown(),
        }),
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
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() })
      .catch((error: unknown) => error);

    expect({ result, requests: apiRequests().length }).toEqual({
      result: objectContaining({ httpStatus: 500 }),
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
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() })
      .catch((error: unknown) => error);

    expect(result).toMatchObject({ message: 'PayPal authentication failed: 0 NETWORK_ERROR' });
  });
});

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
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() })
      .catch((error: unknown) => error);

    expect({ result, withinBudget: Date.now() - started < BUDGET_MS + 400 }).toEqual({
      result: objectContaining({ paypalIssues: ['NETWORK_ERROR'] }),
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
      result: objectContaining({ paypalIssues: ['NETWORK_ERROR'] }),
      withinBudget: true,
    });
  });

  it.each([
    ['skips a retry that would have less than 1 s of the budget left after the wait', 1999, { httpStatus: 503 }, 1],
    ['retries when 1 s of the budget is left after the wait', 2000, { id: 'ORDER1' }, 2],
  ])('%s', async (_name, budgetMs, outcome, requests) => {
    const { apiRequests } = stubPayPal({ api: [json(errorBody('SERVICE_UNAVAILABLE'), 503, { 'Retry-After': '1' })] });
    const client = new PayPalClient('id', 'secret', 'sandbox', { timeoutMs: 30_000, retries: 2, budgetMs });

    const result = client
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, requests: apiRequests().length }).toEqual({
      result: objectContaining(outcome),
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
      .request('authorize order', 'POST', '/v2/checkout/orders/ORDER1/capture', {
        schema: z.unknown(),
        requestId: 'payses_1-capture-order',
      })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, sent }).toEqual({
      result: objectContaining({ paypalIssues: ['CALL_BUDGET_EXHAUSTED'] }),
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

    const result = client
      .request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, tokens: tokenRequests().length }).toEqual({
      result: objectContaining({ httpStatus: 401 }),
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
