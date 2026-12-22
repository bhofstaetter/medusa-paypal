import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const backendRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRequire = createRequire(backendRequire.resolve('@medusajs/medusa/package.json'));
const bundlerRequire = createRequire(medusaRequire.resolve('@medusajs/admin-bundler/package.json'));
const dashboardRequire = createRequire(bundlerRequire.resolve('@medusajs/dashboard/package.json'));
type BuildAdmin = (options: {
  path: string;
  outDir: string;
  backendUrl: string;
  vite: (config: object) => never;
}) => Promise<void>;
type Sdk = new (config: { baseUrl: string; auth: { type: string } }) => {
  client: { fetch: (path: string) => Promise<unknown> };
};
const isFunction = (value: unknown) => typeof value === 'function';
const adminBundler = z.object({ build: z.custom<BuildAdmin>(isFunction) });
const jsSdk = z.object({ default: z.custom<Sdk>(isFunction) });

describe('login of the dashboard that the admin widgets share (admin/lib/request-json.ts)', () => {
  it('the admin build puts the backend URL and the auth settings of the shop into the names the plugin reads', async () => {
    vi.stubEnv('ADMIN_AUTH_TYPE', 'jwt');
    vi.stubEnv('ADMIN_JWT_TOKEN_STORAGE_KEY', 'shop_token');
    onTestFinished(() => void vi.unstubAllEnvs());
    const { build } = adminBundler.parse(medusaRequire('@medusajs/admin-bundler'));
    let viteConfig = {};
    const built = build({
      path: '/app',
      outDir: 'never-written',
      backendUrl: 'https://api.example',
      vite: (config) => {
        viteConfig = config;
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'config read');
      },
    });

    await expect(built).rejects.toThrow('config read');
    expect(viteConfig).toMatchObject({
      define: {
        __BACKEND_URL__: '"https://api.example"',
        __AUTH_TYPE__: '"jwt"',
        __JWT_TOKEN_STORAGE_KEY__: '"shop_token"',
      },
    });
  });

  it('the dashboard logs in with the same names and defaults', () => {
    const client = readFileSync(dashboardRequire.resolve('./src/lib/client/client.ts'), 'utf8');
    expect(client).toContain('const backendUrl = __BACKEND_URL__ ?? "/"');
    expect(client).toContain('const authType = __AUTH_TYPE__ ?? "session"');
    expect(client).toContain('const jwtTokenStorageKey = __JWT_TOKEN_STORAGE_KEY__ || undefined');
  });

  it.each([
    { type: 'session', sent: { credentials: 'include', authorization: null } },
    { type: 'jwt', sent: { credentials: 'omit', authorization: 'Bearer stored under medusa_auth_token' } },
  ])('the SDK of the dashboard sends its $type login like the plugin', async ({ type, sent }) => {
    const { default: Medusa } = jsSdk.parse(dashboardRequire('@medusajs/js-sdk'));
    const requests: object[] = [];
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => (key.includes('auth') ? `stored under ${key}` : null),
        setItem: () => {},
      },
    });
    vi.stubGlobal('fetch', (url: URL, { credentials, headers }: { credentials: string; headers: Headers }) => {
      requests.push({ url: url.href, credentials, authorization: headers.get('authorization') });
      return Promise.resolve(Response.json({}));
    });
    onTestFinished(() => void vi.unstubAllGlobals());

    await new Medusa({ baseUrl: 'https://example.com/medusa/', auth: { type } }).client.fetch('/admin/paypal/status');

    expect(requests).toStrictEqual([{ url: 'https://example.com/medusa/admin/paypal/status', ...sent }]);
  });
});
