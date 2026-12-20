import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { MedusaError } from '@medusajs/framework/utils';

export const PAYMENT_LINK_TOKEN_KEY = 'payment_link_token';

export function newPaymentLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

function digestOf(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function isPaymentLinkToken(stored: unknown, given: unknown): boolean {
  if (typeof stored !== 'string' || stored === '' || typeof given !== 'string') {
    return false;
  }
  return timingSafeEqual(digestOf(stored), digestOf(given));
}

export function isPaymentLinkCollection(metadata: Record<string, unknown> | null | undefined): boolean {
  const token = metadata?.[PAYMENT_LINK_TOKEN_KEY];
  return typeof token === 'string' && token !== '';
}

export function assertStorefrontUrl(storefrontUrl: string | undefined): void {
  if (!/^https?:\/\/[^/\s]/.test(storefrontUrl ?? '')) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'STOREFRONT_URL must be an absolute http(s) URL');
  }
}

export function paymentLinkUrl(collectionId: string, token: string, storefrontUrl: string | undefined): string {
  assertStorefrontUrl(storefrontUrl);
  const base = (storefrontUrl ?? '').replace(/\/+$/, '');
  return `${base}/pay/${collectionId}#token=${token}`;
}

// Serialized like res.json, so the answer is unchanged except for the token, wherever Medusa or a fields query put it
export function withoutPaymentLinkTokens(body: unknown): unknown {
  if (body === undefined) {
    return body;
  }
  return JSON.parse(
    JSON.stringify(body, (key, value: unknown) => (key === PAYMENT_LINK_TOKEN_KEY ? undefined : value)),
  );
}
