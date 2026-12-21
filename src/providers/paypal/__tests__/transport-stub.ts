import { MedusaError } from '@medusajs/framework/utils';
import { vi } from 'vitest';

import { createService, sessionData } from '../_testing';
import { recordedBody, recordedOrder } from './recorded';

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined };
export type ApiReply = Response | (() => Promise<Response>) | 'network-error';

export const recordedToken = recordedBody<{ expires_in: number }>('order-created', 'token');

export function stubPayPal(options: { token?: () => Response; api?: ApiReply[] } = {}) {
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

export const retrieve = () => createService().service.retrievePayment({ data: sessionData() });
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
export const token = () => json(recordedToken);
