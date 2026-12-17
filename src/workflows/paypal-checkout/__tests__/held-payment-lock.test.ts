import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import type { PayPalOrder } from '../../../providers/paypal/client';
import { assertPayPalHoldsNoPaymentOf } from '../index';

type Session = { provider_id: string; status: string; data: Record<string, unknown> };

function queryOf(rows: Record<string, unknown[]>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: async ({ entity }: { entity: string }) => ({ data: rows[entity] ?? [] }) } as unknown as Pick<
    RemoteQueryFunction,
    'graph'
  >;
}

const session = (overrides: Partial<Session> = {}): Session => ({
  provider_id: 'pp_paypal_paypal',
  status: 'pending',
  data: { paypal_order_id: 'ORDER1', status: 'COMPLETED' },
  ...overrides,
});

const cartWith = (...sessions: Session[]) =>
  queryOf({ cart: [{ payment_collection: { payment_sessions: sessions } }] });

function payPalWith(payments: NonNullable<PayPalOrder['purchase_units']>[number]['payments']) {
  const order: PayPalOrder = { id: 'ORDER1', status: 'COMPLETED', purchase_units: [{ payments }] };
  return {
    request: vi.fn<(operation: string, method: 'GET', path: string) => Promise<PayPalOrder>>(async () => order),
  };
}

const payPalWithCapture = (status?: string) => payPalWith({ captures: status ? [{ id: 'CAPTURE1', status }] : [] });
const payPalWithAuthorization = (status: string) => payPalWith({ authorizations: [{ id: 'AUTH1', status }] });

describe('assertPayPalHoldsNoPaymentOf', () => {
  it.each(['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED'])(
    'rejects a change of a cart whose PayPal capture is %s',
    async (status) => {
      const deps = { query: cartWith(session()), paypal: payPalWithCapture(status) };

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        type: 'not_allowed',
        code: 'paypal_payment_held',
        message: expect.stringContaining('PayPal already holds a payment for this cart'),
      });
    },
  );

  it.each(['authorized', 'captured', 'error', 'requires_more'])(
    'rejects like deletePayment whatever the Medusa status (%s) of a session with a held capture',
    async (status) => {
      const deps = { query: cartWith(session({ status })), paypal: payPalWithCapture('COMPLETED') };

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
    },
  );

  it('rejects a new session in a collection whose PayPal capture is pending', async () => {
    const query = queryOf({ payment_collection: [{ payment_sessions: [session()] }] });
    const deps = { query, paypal: payPalWithCapture('PENDING') };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).rejects.toMatchObject({
      code: 'paypal_payment_held',
    });
  });

  it.each(['DECLINED', 'REFUNDED', undefined])(
    'accepts a change when PayPal holds no money (capture %s)',
    async (status) => {
      const deps = { query: cartWith(session()), paypal: payPalWithCapture(status) };

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
    },
  );

  it('rejects a change of a cart whose PayPal authorization is pending review', async () => {
    const deps = { query: cartWith(session()), paypal: payPalWithAuthorization('PENDING') };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
      code: 'paypal_payment_held',
    });
  });

  it.each(['CREATED', 'DENIED', 'VOIDED'])(
    'accepts a change once PayPal decided the authorization (%s)',
    async (status) => {
      const deps = { query: cartWith(session()), paypal: payPalWithAuthorization(status) };

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
    },
  );

  it.each([
    [
      'an unpaid PayPal session',
      'cart',
      cartWith(session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED' } })),
    ],
    ['a session of another provider', 'cart', cartWith(session({ provider_id: 'pp_system_default' }))],
    [
      'a completed cart',
      'cart',
      queryOf({ cart: [{ completed_at: '2026-12-13', payment_collection: { payment_sessions: [session()] } }] }),
    ],
    [
      'the collection of a completed cart',
      'payment_collection',
      queryOf({ payment_collection: [{ cart: { completed_at: '2026-12-13' }, payment_sessions: [session()] }] }),
    ],
  ] as const)('asks PayPal nothing for %s', async (_name, holder, query) => {
    const paypal = payPalWithCapture('PENDING');

    await assertPayPalHoldsNoPaymentOf({ query, paypal }, holder, 'id_1');

    expect(paypal.request).not.toHaveBeenCalled();
  });

  it('accepts a change without PayPal set up when no PayPal session is paid', async () => {
    const deps = { query: cartWith(session({ provider_id: 'pp_system_default' })), paypal: undefined };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
  });

  it('fails instead of guessing when a paid PayPal session exists but PayPal is not set up', async () => {
    const deps = { query: cartWith(session()), paypal: undefined };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
      type: 'unexpected_state',
      message: 'PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed',
    });
  });

  it('accepts a cart without payment collection', async () => {
    const deps = { query: queryOf({ cart: [{ payment_collection: null }] }), paypal: payPalWithCapture('PENDING') };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
  });
});
