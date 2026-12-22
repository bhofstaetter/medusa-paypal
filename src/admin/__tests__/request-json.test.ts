// @vitest-environment jsdom
import { z } from '@medusajs/framework/zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestJson } from '../lib/request-json';

const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const anyAnswer = z.object({});

const buildAdminWith = ({
  backendUrl,
  authType,
  jwtTokenStorageKey,
}: {
  backendUrl?: string;
  authType?: string;
  jwtTokenStorageKey?: string;
}) => {
  vi.stubGlobal('__BACKEND_URL__', backendUrl);
  vi.stubGlobal('__AUTH_TYPE__', authType);
  vi.stubGlobal('__JWT_TOKEN_STORAGE_KEY__', jwtTokenStorageKey);
};

const sentRequest = () => {
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  return { url, credentials: init?.credentials, authorization: new Headers(init?.headers).get('authorization') };
};

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({})));
  localStorage.setItem('medusa_auth_token', 'default-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  localStorage.clear();
});

const COOKIE = { credentials: 'include', authorization: null };
const TOKEN = { credentials: 'omit', authorization: 'Bearer default-token' };

describe('requestJson reaches the backend as the dashboard does', () => {
  it.each([
    { admin: { backendUrl: '/', authType: 'session' }, sent: { url: '/admin/paypal/status', ...COOKIE } },
    { admin: { backendUrl: '/', authType: 'jwt' }, sent: { url: '/admin/paypal/status', ...TOKEN } },
    {
      admin: { backendUrl: 'https://api.example', authType: 'session' },
      sent: { url: 'https://api.example/admin/paypal/status', ...COOKIE },
    },
    {
      admin: { backendUrl: 'https://api.example', authType: 'jwt' },
      sent: { url: 'https://api.example/admin/paypal/status', ...TOKEN },
    },
  ])('$admin.authType with the backend at $admin.backendUrl', async ({ admin, sent }) => {
    buildAdminWith(admin);

    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest()).toStrictEqual(sent);
  });

  it('sends the token unless the auth type is exactly session, like the SDK of the dashboard', async () => {
    buildAdminWith({ authType: '' });

    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest()).toStrictEqual({ url: '/admin/paypal/status', ...TOKEN });
  });

  it.each([
    { backendUrl: '', url: '/admin/paypal/status' },
    { backendUrl: 'https://api.example/', url: 'https://api.example/admin/paypal/status' },
    { backendUrl: 'https://example.com/medusa', url: 'https://example.com/medusa/admin/paypal/status' },
    { backendUrl: 'https://example.com/medusa/', url: 'https://example.com/medusa/admin/paypal/status' },
    { backendUrl: 'https://api.example ', url: 'https://api.example/admin/paypal/status' },
    { backendUrl: 'https://api.example/medusa?x=1#y', url: 'https://api.example/medusa/admin/paypal/status' },
    { backendUrl: 'http:api.example', url: 'http://api.example/admin/paypal/status' },
  ])('joins the backend URL "$backendUrl" and the path', async ({ backendUrl, url }) => {
    buildAdminWith({ backendUrl });

    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest()).toStrictEqual({ url, ...COOKIE });
  });

  it.each(['api.example', 'localhost:9000'])(
    'sends nothing, not even to its own origin, with the backend URL "%s"',
    async (backendUrl) => {
      buildAdminWith({ backendUrl, authType: 'jwt' });

      await expect(requestJson('/admin/paypal/status', anyAnswer)).rejects.toThrow(/Invalid URL/);
      expect(fetchMock.mock.calls).toStrictEqual([]);
    },
  );

  it('sends the session cookie to its own origin in an admin built without these settings', async () => {
    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest()).toStrictEqual({ url: '/admin/paypal/status', ...COOKIE });
  });

  it('reads the token from the storage key of the shop', async () => {
    buildAdminWith({ authType: 'jwt', jwtTokenStorageKey: 'shop_token' });
    localStorage.setItem('shop_token', 'shop-token');

    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest().authorization).toBe('Bearer shop-token');
  });

  it('reads the token from the default key in an admin built without a storage key setting', async () => {
    vi.stubGlobal('__AUTH_TYPE__', 'jwt');

    await requestJson('/admin/paypal/status', anyAnswer);

    expect(sentRequest()).toStrictEqual({ url: '/admin/paypal/status', ...TOKEN });
  });

  it('sends the token, the method and the JSON body of a POST', async () => {
    buildAdminWith({ authType: 'jwt' });

    await requestJson('/admin/payment-links', anyAnswer, { method: 'POST', body: '{"order_id":"order_1"}' });

    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect({ ...sentRequest(), method: init?.method, body: init?.body }).toStrictEqual({
      url: '/admin/payment-links',
      ...TOKEN,
      method: 'POST',
      body: '{"order_id":"order_1"}',
    });
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  it('fails with the text of the backend when no token is stored', async () => {
    buildAdminWith({ authType: 'jwt' });
    localStorage.clear();
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ message: 'Unauthorized' }, { status: 401 })));

    await expect(requestJson('/admin/paypal/status', anyAnswer)).rejects.toThrow(/^Unauthorized$/);
    expect(sentRequest().authorization).toBeNull();
  });
});
