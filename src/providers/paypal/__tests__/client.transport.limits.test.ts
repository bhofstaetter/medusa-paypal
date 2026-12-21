import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { authorizedPayments, createService, order, sessionData } from '../_testing';
import { DELETE_LIMITS } from '../call-budgets';
import { recordedBody, recordedEvent, recordedOrder } from './recorded';
import { json, recordedToken, retrieve, stubPayPal } from './transport-stub';
import { errorBody, VERIFIED } from './unrecordable';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const MEDUSA_STEPS_MS = 2500;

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

  // Past Medusa's 10 s cart lock (create-payment-sessions, core-flows 2.24.1) a completion may charge a voided session
  it.each([
    ['', 0],
    [', after a token that took its whole timeout', 1],
  ])(
    'the client of deletePayment reads the order, voids and checks the void within 10 s%s',
    async (_name, slowToken) => {
      expect(3 * DELETE_LIMITS.budgetMs + MEDUSA_STEPS_MS).toBeLessThanOrEqual(10_000);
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
