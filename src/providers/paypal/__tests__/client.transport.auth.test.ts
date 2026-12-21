import type { IEventBusModuleService, Logger } from '@medusajs/framework/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createService, sessionData } from '../_testing';
import { PayPalProviderService } from '../lib/service';
import { recordedReply } from './recorded';
import { json, recordedToken, retrieve, stubPayPal } from './transport-stub';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TOKEN_LIFETIME_S = recordedToken.expires_in;
const EXPIRY_MARGIN_MS = 60_000;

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
