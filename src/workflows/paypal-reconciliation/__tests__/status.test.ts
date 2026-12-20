import { MedusaError, Modules } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { recordedBody, recordedReply } from '../../../providers/paypal/__tests__/recorded';
import { TRANSACTION_SEARCH_NOT_PERMITTED } from '../../../providers/paypal/__tests__/unrecordable';
import { mockPayPal } from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import { EMPTY_SEARCH, HOURS_AGO, NOW, cacheOf, setup } from '../_testing';
import { payPalStatusOf } from '../index';
import { REQUIRED_WEBHOOK_EVENTS } from '../lib/webhook-subscription';

const WEBHOOK = 'GET /v1/notifications/webhooks/wh';
// One day up to now and a single row: enough to prove the permission
const PROBE =
  'GET /v1/reporting/transactions?start_date=2026-01-09T12%3A00%3A00Z&end_date=2026-01-10T12%3A00%3A00Z&fields=transaction_info&balance_affecting_records_only=N&page_size=1&page=1';
const SETTINGS = {
  client_id: 'id',
  webhook_id: 'wh',
  environment: 'sandbox',
  auto_capture: true,
  retrieve_fields: null,
  brand_name: null,
  soft_descriptor: null,
  disable_funding: null,
  return_url: null,
  cancel_url: null,
};
const NO_RUN = {
  state: 'unknown',
  reason:
    'no run recorded: none since the backend started, none in the last 7 days, or the job runs in another process without a shared cache',
};
const webhookWithout = (...missing: string[]) => {
  const webhook = recordedBody<{ event_types: { name: string }[] }>('webhook-lookup', 'get webhook');
  return { body: { ...webhook, event_types: webhook.event_types.filter(({ name }) => !missing.includes(name)) } };
};
const allOk = { [WEBHOOK]: recordedReply('webhook-lookup', 'get webhook'), [PROBE]: EMPTY_SEARCH };

function world(cache = cacheOf()) {
  const created = setup([], {});
  created.registrations[Modules.CACHING] = cache;
  return { ...created, cache };
}

const paths = (calls: { method: string; path: string }[]) =>
  calls.map(({ method, path }) => `${method} ${path}`).toSorted();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('payPalStatusOf', () => {
  it('reports every check ok, reads PayPal in parallel and neither alerts nor logs', async () => {
    const { container, cache, logs, events } = world();
    await cache.set({
      key: 'paypal:reconciliation:last-run',
      data: { at: HOURS_AGO(1).toISOString(), succeeded: true },
    });
    const calls = mockPayPal(allOk);

    const status = await payPalStatusOf(container, NOW);

    expect({ status, calls: paths(calls), logs, events }).toStrictEqual({
      status: {
        checked_at: '2026-01-10T12:00:00.000Z',
        settings: SETTINGS,
        credentials: { state: 'ok' },
        webhook: {
          state: 'ok',
          url: 'https://example.com/paypal-webhook',
          subscribed: REQUIRED_WEBHOOK_EVENTS,
          missing: [],
        },
        transaction_search: { state: 'ok' },
        last_reconciliation: { state: 'ok', at: '2026-01-10T11:00:00.000Z' },
      },
      calls: [PROBE, WEBHOOK].toSorted(),
      logs: [],
      events: [],
    });
  });

  it('names the required events the webhook does not send, without an alert', async () => {
    const { container, events } = world();
    mockPayPal({ ...allOk, [WEBHOOK]: webhookWithout('PAYMENT.CAPTURE.REFUNDED', 'CUSTOMER.DISPUTE.CREATED') });

    const { webhook } = await payPalStatusOf(container, NOW);

    expect({ webhook, events }).toStrictEqual({
      webhook: {
        state: 'failed',
        url: 'https://example.com/paypal-webhook',
        subscribed: REQUIRED_WEBHOOK_EVENTS.filter(
          (name) => !['PAYMENT.CAPTURE.REFUNDED', 'CUSTOMER.DISPUTE.CREATED'].includes(name),
        ),
        missing: ['PAYMENT.CAPTURE.REFUNDED', 'CUSTOMER.DISPUTE.CREATED'],
      },
      events: [],
    });
  });

  it('reports a webhook PayPal does not know as failed, with PayPal’s refusal and debug id', async () => {
    const { container } = world();
    mockPayPal({ ...allOk, [WEBHOOK]: recordedReply('webhook-lookup', 'get webhook unknown') });

    const { webhook } = await payPalStatusOf(container, NOW);

    expect(webhook).toStrictEqual({
      state: 'failed',
      reason: 'PayPal get webhook failed: 404 INVALID_RESOURCE_ID (debug id debug2)',
    });
  });

  it('reports a missing Transaction Search permission as failed, with PayPal’s refusal', async () => {
    const { container, logs, events } = world();
    mockPayPal({ ...allOk, [PROBE]: { status: 403, body: TRANSACTION_SEARCH_NOT_PERMITTED } });

    const status = await payPalStatusOf(container, NOW);

    expect({ transaction_search: status.transaction_search, logs, events }).toStrictEqual({
      transaction_search: {
        state: 'failed',
        reason: 'PayPal transaction search failed: 403 NOT_AUTHORIZED (debug id debug1)',
      },
      logs: [],
      events: [],
    });
  });

  it('reports checks PayPal could not answer as unknown, after the retries of the call budget', async () => {
    vi.useFakeTimers({ now: NOW });
    const { container } = world();
    // PayPal's own failures come without a body the spec snapshot allows
    const calls = mockPayPal({ [WEBHOOK]: { status: 503 }, [PROBE]: { status: 500 } });

    const pending = payPalStatusOf(container, NOW);
    await vi.runAllTimersAsync();
    const status = await pending;

    expect({ webhook: status.webhook, search: status.transaction_search, calls: calls.length }).toStrictEqual({
      webhook: { state: 'unknown', reason: 'PayPal get webhook failed: 503 UNKNOWN' },
      search: { state: 'unknown', reason: 'PayPal transaction search failed: 500 UNKNOWN' },
      calls: 6,
    });
  });

  it('reports refused credentials as failed and asks PayPal nothing else', async () => {
    const { container } = world();
    const requests: string[] = [];
    const { status, body, headers } = recordedReply('order-created', 'token wrong secret');
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(url);
      return Response.json(body, { status, headers });
    });

    const result = await payPalStatusOf(container, NOW);

    const noToken = { state: 'unknown', reason: 'no PayPal access token' };
    expect({ ...result, requests }).toStrictEqual({
      checked_at: '2026-01-10T12:00:00.000Z',
      settings: SETTINGS,
      credentials: { state: 'failed', reason: 'PayPal authentication failed: 401 invalid_client (debug id debug2)' },
      webhook: noToken,
      transaction_search: noToken,
      last_reconciliation: NO_RUN,
      requests: ['https://api-m.sandbox.paypal.com/v1/oauth2/token'],
    });
  });

  it('reports PayPal unreachable for the token as unknown credentials', async () => {
    const { container } = world();
    vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('fetch failed')));

    const { credentials } = await payPalStatusOf(container, NOW);

    expect(credentials).toStrictEqual({ state: 'unknown', reason: 'PayPal authentication failed: 0 NETWORK_ERROR' });
  });

  it('shows no text of an unexpected error, and logs it', async () => {
    const { container, registrations, logs } = world();
    Object.assign(registrations, configRegistrationOf(providerEntryOf({ webhook_id: 'wh/../x' })));
    mockPayPal(allOk);

    const { webhook } = await payPalStatusOf(container, NOW);

    expect({ webhook, logs }).toStrictEqual({
      webhook: { state: 'unknown', reason: 'unexpected error, see the server log' },
      logs: ['error [paypal] status check failed: PayPal webhook id has an invalid format'],
    });
  });

  it.each([
    [true, { state: 'ok', at: '2026-01-10T11:00:00.000Z' }],
    [false, { state: 'failed', at: '2026-01-10T11:00:00.000Z' }],
  ])('shows the last reconciliation run, succeeded %s', async (succeeded, shown) => {
    const { container, cache } = world();
    await cache.set({ key: 'paypal:reconciliation:last-run', data: { at: HOURS_AGO(1).toISOString(), succeeded } });
    mockPayPal(allOk);

    const { last_reconciliation } = await payPalStatusOf(container, NOW);

    expect(last_reconciliation).toStrictEqual(shown);
  });

  it('says honestly when no run is recorded', async () => {
    const { container } = world();
    mockPayPal(allOk);

    const { last_reconciliation } = await payPalStatusOf(container, NOW);

    expect(last_reconciliation).toStrictEqual(NO_RUN);
  });

  it('keeps the result for 60 seconds, so that reloading the page does not ask PayPal again', async () => {
    const { container, cache } = world();
    const calls = mockPayPal(allOk);

    const first = await payPalStatusOf(container, NOW);
    const second = await payPalStatusOf(container, new Date(NOW.getTime() + 30_000));

    expect({ second, calls: calls.length, ttl: cache.entries.get('paypal:status')?.ttl }).toStrictEqual({
      second: first,
      calls: 2,
      ttl: 60,
    });
  });

  it('checks without the cache when it fails', async () => {
    const failing = {
      ...cacheOf(),
      get: async () => Promise.reject(new Error('redis down')),
      set: async () => Promise.reject(new Error('redis down')),
    };
    const { container } = world(failing);
    mockPayPal(allOk);

    const status = await payPalStatusOf(container, NOW);

    expect([status.credentials, status.last_reconciliation]).toStrictEqual([{ state: 'ok' }, NO_RUN]);
  });

  // medusa-config.ts may leave out Medusa's caching module
  it.each([
    ['not registered', undefined],
    [
      'failing to resolve',
      {
        get: () => {
          throw new MedusaError(MedusaError.Types.NOT_FOUND, "Could not resolve 'caching'");
        },
      },
    ],
  ])('checks PayPal on every load without a recorded run when the caching module is %s', async (_name, property) => {
    const { container, registrations } = world();
    Object.defineProperty(registrations, Modules.CACHING, property ?? { value: undefined });
    const calls = mockPayPal(allOk);

    const first = await payPalStatusOf(container, NOW);
    await payPalStatusOf(container, NOW);

    expect({ credentials: first.credentials, run: first.last_reconciliation, calls: calls.length }).toStrictEqual({
      credentials: { state: 'ok' },
      run: NO_RUN,
      calls: 4,
    });
  });

  it('refuses without a PayPal provider', async () => {
    const { container, registrations } = world();
    Object.assign(registrations, configRegistrationOf());

    await expect(payPalStatusOf(container, NOW)).rejects.toThrow('The PayPal provider is not registered');
  });
});
