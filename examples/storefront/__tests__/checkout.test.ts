import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startPayPalPayment } from '../checkout';

const medusaFake = vi.hoisted(() => ({
  store: {
    cart: { retrieve: vi.fn<(id: string) => Promise<unknown>>(), complete: vi.fn<(id: string) => Promise<unknown>>() },
    payment: { initiatePaymentSession: vi.fn<(cart: unknown, body: unknown) => Promise<unknown>>() },
  },
  client: { fetch: vi.fn<(path: string, init: unknown) => Promise<unknown>>() },
}));

// createServerFn(...).handler(fn) and .validator(schema).handler(fn) become plain functions that call fn with { data }
const handlerOf = vi.hoisted(
  () =>
    (parse: (data: unknown) => unknown) =>
    (fn: (input: { data: unknown }) => unknown) =>
    (input?: { data: unknown }) =>
      fn({ data: parse(input?.data) }),
);
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => ({
    handler: handlerOf((data) => data),
    validator: (schema: { parse: (data: unknown) => unknown }) => ({
      handler: handlerOf((data) => schema.parse(data)),
    }),
  }),
}));
vi.mock('@tanstack/react-start/server', () => ({ getCookie: () => 'cart_1' }));
vi.mock('@tanstack/react-router', () => ({ notFound: () => ({ notFound: true }) }));
vi.mock('../medusa', () => ({ medusa: () => medusaFake }));

const sessionData = { paypal_order_id: 'PP-1', intent: 'CAPTURE' as const };

function sessionWith(data: unknown) {
  medusaFake.store.payment.initiatePaymentSession.mockResolvedValue({
    payment_collection: { payment_sessions: [{ provider_id: 'pp_paypal_paypal', data }] },
  });
}

describe('startPayPalPayment', () => {
  beforeEach(() => {
    medusaFake.store.cart.retrieve.mockResolvedValue({ cart: { id: 'cart_1', completed_at: null } });
  });

  it('returns the approve_url of the session as approveUrl', async () => {
    sessionWith({ ...sessionData, approve_url: 'https://www.paypal.com/checkoutnow?token=PP-1' });

    await expect(startPayPalPayment()).resolves.toEqual({
      paypalOrderId: 'PP-1',
      intent: 'CAPTURE',
      approveUrl: 'https://www.paypal.com/checkoutnow?token=PP-1',
    });
  });

  it('omits approveUrl when the session has none', async () => {
    sessionWith(sessionData);

    const result = await startPayPalPayment();

    expect(result).toEqual({ paypalOrderId: 'PP-1', intent: 'CAPTURE' });
    expect(result).not.toHaveProperty('approveUrl');
  });

  it('throws when approve_url is not a URL', async () => {
    sessionWith({ ...sessionData, approve_url: 'not a url' });

    await expect(startPayPalPayment()).rejects.toThrow('Invalid URL');
  });
});
