import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PayPalProviderService } from '../../../providers/paypal/_testing';
import { PayPalClient } from '../../../providers/paypal/client';
import { configModuleOf, providerEntryOf } from '../_testing';
import { payPalClientOf, payPalSettingsOf, payPalWebhookIdOf } from '../index';

const containerOf = (configModule: unknown) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container only provides resolve
  ({
    resolve: (key: string) => (key === ContainerRegistrationKeys.CONFIG_MODULE ? configModule : undefined),
  }) as MedusaContainer;

const FOREIGN_ENTRY = {
  resolve: './src/modules/stripe-like',
  id: 'paypal',
  options: { client_id: 'foreign', client_secret: 'foreign', webhook_id: 'foreign' },
};

function stubPayPal() {
  const requests: { url: string; authorization: string | null }[] = [];
  const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>((url, init) => {
    requests.push({ url, authorization: new Headers(init.headers).get('Authorization') });
    return Promise.resolve(
      url.endsWith('/v1/oauth2/token')
        ? new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }))
        : new Response(JSON.stringify({ id: 'ORDER1', status: 'CREATED' })),
    );
  });
  vi.stubGlobal('fetch', fetchStub);
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('payPalClientOf', () => {
  it.each([
    ['no modules', {}],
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

    await payPalClientOf(containerOf(configModule))?.request('get order', 'GET', '/v2/checkout/orders/ORDER1', {
      schema: z.unknown(),
    });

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
    await client?.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });
    await payPalClientOf(container)?.request('get order', 'GET', '/v2/checkout/orders/ORDER1', { schema: z.unknown() });

    expect(payPalClientOf(container)).toBe(client);
    expect(payPalClientOf(container, limits)).toBe(payPalClientOf(container, limits));
    expect(payPalClientOf(container, limits)).not.toBe(client);
    expect(requests.filter(({ url }) => url.endsWith('/v1/oauth2/token'))).toHaveLength(1);
  });

  it.each([
    ['another id', { id: 'shop' }, 'found id "shop"'],
    ['an empty id', { id: '' }, 'found id ""'],
    ['an undefined id', { id: undefined }, 'found no id'],
  ])('refuses a PayPal provider registered with %s', (_name, entry, found) => {
    const container = containerOf(configModuleOf(providerEntryOf({}, entry)));

    expect(() => payPalClientOf(container)).toThrow(
      `Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); ${found}`,
    );
  });

  it('refuses a PayPal provider registered without id', () => {
    const { id: _id, ...entry } = providerEntryOf();

    expect(() => payPalClientOf(containerOf(configModuleOf(entry)))).toThrow(
      'Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found no id',
    );
  });

  it('finds PayPal next to a payment provider without id', () => {
    const container = containerOf(configModuleOf({ resolve: './src/modules/invoice', options: {} }, providerEntryOf()));

    expect(payPalClientOf(container)).toBeInstanceOf(PayPalClient);
    expect([payPalWebhookIdOf(container), payPalSettingsOf(container)?.['client_id']]).toEqual(['wh', 'id']);
  });

  it('takes the provider with id paypal also when it is resolved by a path', () => {
    const entry = providerEntryOf(
      {},
      { resolve: './node_modules/@bhofstaetter/medusa-paypal/.medusa/server/src/providers/paypal' },
    );
    PayPalProviderService.validateOptions(entry.options);

    expect(payPalClientOf(containerOf(configModuleOf(entry)))).toBeDefined();
  });

  it('finds no PayPal for a provider of another plugin with id paypal', () => {
    expect(payPalClientOf(containerOf(configModuleOf(FOREIGN_ENTRY)))).toBeUndefined();
  });

  it.each([
    ['its package name', {}],
    ['a path', { resolve: './src/modules/paypal' }],
  ])('takes the own entry, resolved by %s, behind a provider of another plugin with id paypal', (_name, resolve) => {
    const entry = providerEntryOf({ client_id: 'own', webhook_id: 'own-wh' }, resolve);
    PayPalProviderService.validateOptions(entry.options);
    const container = containerOf(configModuleOf(FOREIGN_ENTRY, entry));

    expect([payPalWebhookIdOf(container), payPalSettingsOf(container)?.['client_id']]).toEqual(['own-wh', 'own']);
  });
});

describe('payPalSettingsOf', () => {
  it('finds no settings without a PayPal provider', () => {
    expect(payPalSettingsOf(containerOf(configModuleOf()))).toBeUndefined();
  });

  it('shows every option but the secret, with the defaults the provider applies', () => {
    const container = containerOf(configModuleOf(providerEntryOf()));

    expect(payPalSettingsOf(container)).toStrictEqual({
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
    });
  });

  it('shows the configured values and nothing outside the allowlist', () => {
    const options = {
      environment: 'production',
      auto_capture: false,
      retrieve_fields: ['payer.email_address'],
      brand_name: 'Shop',
      soft_descriptor: 'SHOP',
      disable_funding: ['card'],
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
      access_token: 'leaked',
    };
    const container = containerOf(configModuleOf(providerEntryOf(options)));

    expect(payPalSettingsOf(container)).toStrictEqual({
      client_id: 'id',
      webhook_id: 'wh',
      environment: 'production',
      auto_capture: false,
      retrieve_fields: ['payer.email_address'],
      brand_name: 'Shop',
      soft_descriptor: 'SHOP',
      disable_funding: ['card'],
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });
  });

  it('classifies every provider option, the secret as secret', () => {
    const settings = payPalSettingsOf(containerOf(configModuleOf(providerEntryOf())));

    expect(Object.keys(settings ?? {}).toSorted()).toStrictEqual([
      'auto_capture',
      'brand_name',
      'cancel_url',
      'client_id',
      'disable_funding',
      'environment',
      'retrieve_fields',
      'return_url',
      'soft_descriptor',
      'webhook_id',
    ]);
  });
});
