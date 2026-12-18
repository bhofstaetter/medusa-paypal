import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { specViolations } from './paypal-spec';
import { recording, recordingNames } from './recorded';
import { Sanitizer, leaksOf } from './recorder/sanitize';
import type { Exchange } from './recorder/sanitize';

const names = recordingNames();

// Answers where PayPal itself departs from its published spec; each is a fact about PayPal, not about the plugin
const SPEC_DEVIATIONS = new Set([
  // PayPal-Mock-Response INTERNAL_SERVER_ERROR answers without debug_id, which the spec marks as required
  "order-created/authorize server error: POST /v2/checkout/orders/{id}/authorize response 500: / must have required property 'debug_id' [#/required]",
  // The spec lists no 404 for a window PayPal has not indexed yet, only other names and messages
  'transaction-search/search not indexed yet: GET /v1/reporting/transactions response 404: / must match exactly one schema in oneOf [#/oneOf]',
  'transaction-search/search not indexed yet: GET /v1/reporting/transactions response 404: /name must be equal to one of the allowed values [#/properties/name/enum]',
  'transaction-search/search not indexed yet: GET /v1/reporting/transactions response 404: /message must be equal to one of the allowed values [#/properties/message/enum]',
]);

describe('recorded PayPal answers', () => {
  it('exist', () => {
    expect(names.length).toBeGreaterThan(0);
  });

  it.each(names)('%s holds no secret, person or account data', (name) => {
    const text = readFileSync(join(__dirname, 'recordings', `${name}.json`), 'utf8');

    expect(leaksOf(text)).toEqual([]);
  });

  it.each(names)('%s names every step once', (name) => {
    const steps = recording(name).map((exchange) => exchange.name);

    expect(new Set(steps).size).toBe(steps.length);
  });

  it.each(names)('%s matches the PayPal spec snapshot', (name) => {
    const violations = recording(name)
      // The snapshot has no OAuth spec; the simulator's sample events are not part of the plugin's API surface
      .filter(({ request }) => !['/v1/oauth2/token', '/v1/notifications/simulate-event'].includes(request.path))
      .flatMap(({ name: step, request, response }) =>
        specViolations({
          method: request.method,
          path: request.path,
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          status: response.status,
          reply: response.body,
        }).map((violation) => `${name}/${step}: ${violation}`),
      )
      .filter((violation) => !SPEC_DEVIATIONS.has(violation));

    expect(violations).toEqual([]);
  });
});

const exchangeOf = (path: string, body: unknown, headers: Record<string, string> = {}): Exchange => ({
  name: 'step',
  request: { method: 'GET', path, headers: {} },
  response: { status: 200, headers, body },
});

describe('Sanitizer', () => {
  const order = {
    id: '5O190127TN364715T',
    status: 'COMPLETED',
    create_time: '2026-12-17T21:03:12Z',
    payer: {
      email_address: 'sb-abc123@personal.example.com',
      payer_id: 'QYR5Z8XDVJNXQ',
      name: { given_name: 'Real', surname: 'Person' },
      address: { country_code: 'DE' },
    },
    purchase_units: [
      {
        custom_id: 'payses_rec1',
        payee: { email_address: 'sb-shop@business.example.com', merchant_id: 'M4RCH4NT1D0AB' },
        payments: {
          authorizations: [
            {
              id: '0VF52814937998046',
              expiration_time: '2027-01-15T21:03:12Z',
              links: [{ href: 'https://api.sandbox.paypal.com/v2/payments/authorizations/0VF52814937998046' }],
            },
          ],
          captures: [{ id: '3C679366HH908993F', status: 'COMPLETED' }],
        },
      },
    ],
  };

  it('replaces ids, people and accounts by numbered placeholders and keeps the distances of times', () => {
    const [sanitized] = new Sanitizer({ payses_rec1: 'payses_1' }).sanitize([
      exchangeOf('/v2/checkout/orders/5O190127TN364715T', order, { 'paypal-debug-id': 'f1381859e0876' }),
    ]);

    expect(sanitized).toEqual({
      name: 'step',
      request: { method: 'GET', path: '/v2/checkout/orders/ORDER1', headers: {} },
      response: {
        status: 200,
        headers: { 'paypal-debug-id': 'debug1' },
        body: {
          id: 'ORDER1',
          status: 'COMPLETED',
          create_time: '2026-01-01T00:00:00Z',
          payer: {
            email_address: 'buyer@example.com',
            payer_id: 'PAYERAZZZZZZZ',
            name: { given_name: 'John', surname: 'Doe' },
            address: { country_code: 'DE' },
          },
          purchase_units: [
            {
              custom_id: 'payses_1',
              payee: { email_address: 'merchant@example.com', merchant_id: 'MERCHANTAZZZZ' },
              payments: {
                authorizations: [
                  {
                    id: 'AUTH1',
                    expiration_time: '2026-01-30T00:00:00Z',
                    links: [{ href: 'https://api.sandbox.paypal.com/v2/payments/authorizations/AUTH1' }],
                  },
                ],
                captures: [{ id: 'CAP1', status: 'COMPLETED' }],
              },
            },
          ],
        },
      },
    });
  });

  it('gives the same answer the same placeholders on every recording', () => {
    expect(new Sanitizer().sanitize([exchangeOf('/x', order)])).toEqual(
      new Sanitizer().sanitize([exchangeOf('/x', order)]),
    );
  });

  it('numbers unknown ids and keeps times when told to', () => {
    const [sanitized] = new Sanitizer({}, { keepTimes: true }).sanitize([
      exchangeOf('/v1/notifications/simulate-event', {
        id: 'WH-6F207351SC284371F-0KX52201050121307',
        create_time: '2018-08-15T14:30:10-07:00',
        summary: 'capture 4L335234718889942 reversed',
      }),
    ]);

    expect(sanitized?.response.body).toEqual({
      id: 'WH-1',
      create_time: '2018-08-15T14:30:10-07:00',
      summary: 'capture ID1 reversed',
    });
  });
});

describe('leaksOf', () => {
  it.each([
    ['an account email', '"sb-abc@personal.example.com"', 'email sb-abc@personal.example.com'],
    ['a PayPal id', '"5O190127TN364715T"', 'PayPal id 5O190127TN364715T'],
    ['a payer id', '"QYR5Z8XDVJNXQ"', 'PayPal id QYR5Z8XDVJNXQ'],
    ['an access token', `"A21AA${'x'.repeat(30)}"`, 'access token'],
    ['a client id', `"${'Ab1_'.repeat(20)}"`, 'long token Ab1_Ab...'],
    ['a bearer header', '"Bearer abcdefgh123"', 'authorization header'],
    [
      'a webhook event id',
      '"WH-6F207351SC284371F-0KX52201050121307"',
      'webhook event id WH-6F207351SC284371F-0KX52201050121307',
    ],
    ['a debug id', '"f1381859e0876"', 'debug id "f1381859e0876"'],
  ])('finds %s', (_name, text, leak) => {
    expect(leaksOf(text)).toContain(leak);
  });

  it('accepts placeholders', () => {
    expect(
      leaksOf('"ORDER1" "CAP12" "buyer@example.com" "merchant@example.com" "WH-3" "debug1" "PAYERAZZZZZZZ"'),
    ).toEqual([]);
  });
});
