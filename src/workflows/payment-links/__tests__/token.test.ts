import { describe, expect, it } from 'vitest';

import {
  PAYMENT_LINK_TOKEN_KEY,
  assertStorefrontUrl,
  isPaymentLinkCollection,
  isPaymentLinkToken,
  newPaymentLinkToken,
  paymentLinkUrl,
  withoutPaymentLinkTokens,
} from '../lib/token';

describe('isPaymentLinkCollection', () => {
  it('recognizes a collection that carries a payment link token', () => {
    expect(isPaymentLinkCollection({ [PAYMENT_LINK_TOKEN_KEY]: 'abc', other: 1 })).toBe(true);
  });

  it.each([
    ['no metadata', null],
    ['metadata without a token', { other: 'abc' }],
    ['an empty token', { [PAYMENT_LINK_TOKEN_KEY]: '' }],
    ['a non-string token', { [PAYMENT_LINK_TOKEN_KEY]: 42 }],
  ])('does not take a collection with %s for a payment link', (_name, metadata) => {
    expect(isPaymentLinkCollection(metadata)).toBe(false);
  });
});

describe('isPaymentLinkToken', () => {
  it('accepts the stored token', () => {
    const token = newPaymentLinkToken();

    expect(isPaymentLinkToken(token, token)).toBe(true);
  });

  it.each([
    ['another token', newPaymentLinkToken()],
    ['an empty token', ''],
    ['a prefix of the token', 'abc'],
    ['a missing token', undefined],
    ['a non-string token', 42],
  ])('rejects %s', (_name, given) => {
    expect(isPaymentLinkToken('abcdef', given)).toBe(false);
  });

  it.each([undefined, null, ''])('rejects every token when none is stored (%s)', (stored) => {
    expect(isPaymentLinkToken(stored, '')).toBe(false);
  });
});

describe('newPaymentLinkToken', () => {
  it('creates distinct URL-safe tokens with 256 bits', () => {
    const [first, second] = [newPaymentLinkToken(), newPaymentLinkToken()];

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('paymentLinkUrl', () => {
  it('appends the pay path to the storefront URL', () => {
    expect(paymentLinkUrl('paycol_1', 'tok', 'https://shop.test/')).toBe('https://shop.test/pay/paycol_1#token=tok');
  });

  it.each([undefined, '', '/shop', 'ftp://shop.test'])('rejects the storefront URL %s', (storefrontUrl) => {
    expect(() => paymentLinkUrl('paycol_1', 'tok', storefrontUrl)).toThrow('STOREFRONT_URL');
  });
});

describe('assertStorefrontUrl', () => {
  it.each(['http://localhost:8000', 'https://shop.test'])('accepts the absolute URL %s', (storefrontUrl) => {
    expect(() => assertStorefrontUrl(storefrontUrl)).not.toThrow();
  });

  it.each([undefined, '', 'shop.test', 'http://', 'https:// shop'])(
    'rejects the storefront URL %s',
    (storefrontUrl) => {
      expect(() => assertStorefrontUrl(storefrontUrl)).toThrow('STOREFRONT_URL must be an absolute http(s) URL');
    },
  );
});

describe('paymentLinkUrl trailing slashes', () => {
  it('drops every trailing slash of the storefront URL', () => {
    expect(paymentLinkUrl('paycol_1', 'tok', 'https://shop.test///')).toBe('https://shop.test/pay/paycol_1#token=tok');
  });
});

describe('PAYMENT_LINK_TOKEN_KEY', () => {
  it('names the metadata key the token is stored under', () => {
    expect(PAYMENT_LINK_TOKEN_KEY).toBe('payment_link_token');
  });
});

const linkCollection = (metadata: Record<string, unknown> | null) => ({
  id: 'paycol_1',
  status: 'not_paid',
  amount: 70,
  created_at: new Date('2026-12-14T12:00:00Z'),
  metadata,
});

describe('withoutPaymentLinkTokens', () => {
  it('keeps the payment collections of a single order but drops the link token', () => {
    const body = {
      order: { id: 'order_1', payment_collections: [linkCollection({ [PAYMENT_LINK_TOKEN_KEY]: 'abc', note: 'x' })] },
    };

    expect(withoutPaymentLinkTokens(body)).toEqual({
      order: {
        id: 'order_1',
        payment_collections: [
          {
            id: 'paycol_1',
            status: 'not_paid',
            amount: 70,
            created_at: '2026-12-14T12:00:00.000Z',
            metadata: { note: 'x' },
          },
        ],
      },
    });
  });

  it('drops the link token from every order of the order list', () => {
    const body = {
      orders: [
        { id: 'order_1', payment_collections: [linkCollection({ [PAYMENT_LINK_TOKEN_KEY]: 'abc' })] },
        { id: 'order_2', payment_collections: [linkCollection(null)] },
      ],
      count: 2,
    };

    expect(JSON.stringify(withoutPaymentLinkTokens(body))).not.toContain('abc');
    expect(withoutPaymentLinkTokens(body)).toMatchObject({
      orders: [{ payment_collections: [{ metadata: {} }] }, { payment_collections: [{ metadata: null }] }],
      count: 2,
    });
  });

  it('answers exactly what res.json would send for a body without token', () => {
    const body = { type: 'cart', cart: { id: 'cart_1', total: 70 }, error: { message: 'no' } };

    expect(withoutPaymentLinkTokens(body)).toEqual(JSON.parse(JSON.stringify(body)));
  });

  it('leaves an empty answer as it is', () => {
    expect(withoutPaymentLinkTokens(undefined)).toBeUndefined();
  });
});
