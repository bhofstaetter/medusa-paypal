import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configModuleOf, providerEntryOf } from '../_testing';
import { payPalClientOf } from '../index';

const containerOf = (configModule: unknown) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container only provides resolve
  ({
    resolve: (key: string) => (key === ContainerRegistrationKeys.CONFIG_MODULE ? configModule : undefined),
  }) as MedusaContainer;

function stubPayPal() {
  const requests: { url: string; authorization: string | null }[] = [];
  const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url, init) => {
    requests.push({ url, authorization: new Headers(init.headers).get('Authorization') });
    return url.endsWith('/v1/oauth2/token')
      ? new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }))
      : new Response(JSON.stringify({ id: 'ORDER1', status: 'CREATED' }));
  });
  vi.stubGlobal('fetch', fetchStub);
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('payPalClientOf', () => {
  it.each([
    ['no payment module', { modules: {} }],
    ['a payment module without options', { modules: { payment: true } }],
    ['a payment module without providers', { modules: { payment: { options: {} } } }],
    ['only other providers', configModuleOf({ resolve: '@medusajs/medusa/payment-stripe', id: 'stripe', options: {} })],
  ])('finds no PayPal for %s', (_name, configModule) => {
    expect(payPalClientOf(containerOf(configModule))).toBeUndefined();
  });

  it.each([
    ['production', 'https://api-m.paypal.com'],
    ['sandbox', 'https://api-m.sandbox.paypal.com'],
    [undefined, 'https://api-m.sandbox.paypal.com'],
  ])('talks to %s PayPal with the credentials of the provider options', async (environment, baseUrl) => {
    const requests = stubPayPal();
    const configModule = configModuleOf(providerEntryOf({ client_id: 'cid', client_secret: 'csecret', environment }));

    await payPalClientOf(containerOf(configModule))?.request('get order', 'GET', '/v2/checkout/orders/ORDER1');

    expect(requests).toEqual([
      { url: `${baseUrl}/v1/oauth2/token`, authorization: `Basic ${btoa('cid:csecret')}` },
      { url: `${baseUrl}/v2/checkout/orders/ORDER1`, authorization: 'Bearer token' },
    ]);
  });

  it('keeps one client per configuration and limits, so the OAuth token is reused', async () => {
    const requests = stubPayPal();
    const container = containerOf(configModuleOf(providerEntryOf()));
    const limits = { timeoutMs: 5000, retries: 0 };

    const client = payPalClientOf(container);
    await client?.request('get order', 'GET', '/v2/checkout/orders/ORDER1');
    await payPalClientOf(container)?.request('get order', 'GET', '/v2/checkout/orders/ORDER1');

    expect(payPalClientOf(container)).toBe(client);
    expect(payPalClientOf(container, limits)).toBe(payPalClientOf(container, limits));
    expect(payPalClientOf(container, limits)).not.toBe(client);
    expect(requests.filter(({ url }) => url.endsWith('/v1/oauth2/token'))).toHaveLength(1);
  });

  it('refuses a PayPal provider registered under another id', () => {
    const container = containerOf(configModuleOf(providerEntryOf({}, { id: 'shop' })));

    expect(() => payPalClientOf(container)).toThrow(
      'Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found id "shop"',
    );
  });

  it('takes the provider with id paypal also when it is resolved by a path', () => {
    const entry = providerEntryOf(
      {},
      { resolve: './node_modules/@bhofstaetter/medusa-paypal/.medusa/server/src/providers/paypal' },
    );

    expect(payPalClientOf(containerOf(configModuleOf(entry)))).toBeDefined();
  });
});
