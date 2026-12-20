import type { IPaymentModuleService, RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import { PayPalApiError } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { authorization, capture, paypalOrder } from '../../paypal-reconciliation/_testing';
import { assertPayPalHoldsNoPaymentOf } from '../index';

type Session = {
  id?: string;
  provider_id: string;
  status: string;
  amount?: number;
  currency_code?: string;
  data: Record<string, unknown>;
};

function queryOf(rows: Record<string, unknown[]>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: async ({ entity }: { entity: string }) => ({ data: rows[entity] ?? [] }) } as unknown as Pick<
    RemoteQueryFunction,
    'graph'
  >;
}

function depsOf(query: Pick<RemoteQueryFunction, 'graph'>, paypal: ReturnType<typeof payPalWith> | undefined) {
  const writes: unknown[] = [];
  const lockKeys: string[] = [];
  const locking = {
    acquire: async (key: string | string[]) => void lockKeys.push(String(key)),
    release: async () => true,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only updatePaymentSession
  const payment = {
    updatePaymentSession: async (data: unknown) => writes.push(data),
  } as unknown as IPaymentModuleService;
  return { deps: { query, paypal, locking, payment }, writes, lockKeys };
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
  const order: PayPalOrder = paypalOrder(payments);
  return {
    request: vi.fn<(operation: string, method: 'GET', path: string) => Promise<PayPalOrder>>(async () => order),
  };
}

const payPalWithCapture = (status?: string) => payPalWith({ captures: status ? [capture(status)] : [] });
const payPalWithAuthorization = (status: string) => payPalWith({ authorizations: [authorization(status)] });

const marked = (status = 'APPROVED') =>
  session({
    id: 'payses_1',
    amount: 110,
    currency_code: 'eur',
    data: { paypal_order_id: 'ORDER1', status, payment_requested_at: '2026-12-17T20:00:00.000Z' },
  });

describe('assertPayPalHoldsNoPaymentOf', () => {
  it.each(['PENDING', 'COMPLETED', 'PARTIALLY_REFUNDED'])(
    'rejects a change of a cart whose PayPal capture is %s',
    async (status) => {
      const { deps } = depsOf(cartWith(session()), payPalWithCapture(status));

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
      const { deps } = depsOf(cartWith(session({ status })), payPalWithCapture('COMPLETED'));

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
    },
  );

  it('rejects a new session in a collection whose PayPal capture is pending', async () => {
    const query = queryOf({ payment_collection: [{ payment_sessions: [session()] }] });
    const { deps } = depsOf(query, payPalWithCapture('PENDING'));

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).rejects.toMatchObject({
      code: 'paypal_payment_held',
    });
  });

  it.each(['DECLINED', 'REFUNDED', undefined])(
    'accepts a change when PayPal holds no money (capture %s)',
    async (status) => {
      const { deps } = depsOf(cartWith(session()), payPalWithCapture(status));

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
    },
  );

  it('rejects a change of a cart whose PayPal authorization is pending review', async () => {
    const { deps } = depsOf(cartWith(session()), payPalWithAuthorization('PENDING'));

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
      code: 'paypal_payment_held',
    });
  });

  it.each(['CREATED', 'DENIED', 'VOIDED'])(
    'accepts a change once PayPal decided the authorization (%s)',
    async (status) => {
      const { deps } = depsOf(cartWith(session()), payPalWithAuthorization(status));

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

    await assertPayPalHoldsNoPaymentOf(depsOf(query, paypal).deps, holder, 'id_1');

    expect(paypal.request).not.toHaveBeenCalled();
  });

  it('accepts a change without PayPal set up when no PayPal session is paid', async () => {
    const { deps } = depsOf(cartWith(session({ provider_id: 'pp_system_default' })), undefined);

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
  });

  it('fails instead of guessing when a paid PayPal session exists but PayPal is not set up', async () => {
    const { deps } = depsOf(cartWith(session()), undefined);

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
      type: 'unexpected_state',
      message: 'PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed',
    });
  });

  it('accepts a cart without payment collection', async () => {
    const { deps } = depsOf(queryOf({ cart: [{ payment_collection: null }] }), payPalWithCapture('PENDING'));

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
  });
  describe('for a session marked before the charge, whose answer from PayPal may be lost', () => {
    it('rejects the change under the completion lock when PayPal holds the money', async () => {
      const paypal = payPalWithCapture('COMPLETED');
      const { deps, writes, lockKeys } = depsOf(cartWith(marked()), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(lockKeys).toEqual(['cart_1']);
      expect(paypal.request).toHaveBeenCalledExactlyOnceWith('get order', 'GET', '/v2/checkout/orders/ORDER1');
      expect(writes).toEqual([]);
    });

    it('accepts the change and removes the mark when PayPal holds no money', async () => {
      const paypal = payPalWithCapture();
      const { deps, writes } = depsOf(cartWith(marked('CREATED')), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(paypal.request).toHaveBeenCalledOnce();
      expect(writes).toEqual([
        {
          id: 'payses_1',
          amount: 110,
          currency_code: 'eur',
          data: { paypal_order_id: 'ORDER1', status: 'CREATED', payment_requested_at: null },
        },
      ]);
    });

    it('asks PayPal nothing once the mark is cleared', async () => {
      const paypal = payPalWithCapture('COMPLETED');
      const cleared = session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED', payment_requested_at: null } });
      const { deps, lockKeys } = depsOf(cartWith(cleared), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(paypal.request).not.toHaveBeenCalled();
      expect(lockKeys).toEqual([]);
    });

    it('decides on the sessions read under the lock, after a charge that held it has ended', async () => {
      const rows = [[marked()], [session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED' } })]];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph
      const query = {
        graph: async () => ({ data: [{ payment_collection: { payment_sessions: rows.shift() } }] }),
      } as unknown as Pick<RemoteQueryFunction, 'graph'>;
      const paypal = payPalWithCapture('COMPLETED');
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual(['cart_1']);
      expect(paypal.request).not.toHaveBeenCalled();
    });

    it('refuses a new payment session without lock while PayPal holds the money', async () => {
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });
      const paypal = payPalWithCapture('PENDING');
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(lockKeys).toEqual([]);
    });

    // Medusa deletes the marked session under its cart lock, and deletePayment asks PayPal again
    it('accepts a new payment session without lock and leaves the mark to the session it replaces', async () => {
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });
      const paypal = payPalWithCapture();
      const { deps, lockKeys, writes } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).resolves.toBeUndefined();
      expect({ lockKeys, writes, reads: paypal.request.mock.calls.length }).toEqual({
        lockKeys: [],
        writes: [],
        reads: 1,
      });
    });

    // like deletePayment: PayPal answers 404 for an order it no longer knows, e.g. one it let expire unpaid
    it('accepts the change when PayPal no longer knows the order', async () => {
      const paypal = payPalWithCapture();
      paypal.request.mockRejectedValue(new PayPalApiError('get order', 404, ['INVALID_RESOURCE_ID']));
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });

      await expect(
        assertPayPalHoldsNoPaymentOf(depsOf(query, paypal).deps, 'payment_collection', 'pay_col_1'),
      ).resolves.toBeUndefined();
      await expect(
        assertPayPalHoldsNoPaymentOf(depsOf(cartWith(marked()), paypal).deps, 'cart', 'cart_1'),
      ).resolves.toBeUndefined();
    });

    it('refuses to delete a collection when a 404 does not come from PayPal', async () => {
      const paypal = payPalWithCapture();
      paypal.request.mockRejectedValue(new PayPalApiError('get order', 404, ['INVALID_JSON_RESPONSE']));
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });

      await expect(
        assertPayPalHoldsNoPaymentOf(depsOf(query, paypal).deps, 'payment_collection', 'pay_col_1'),
      ).rejects.toThrow('PayPal get order failed: 404 INVALID_JSON_RESPONSE');
    });

    it('refuses the change and keeps the mark when PayPal cannot be asked', async () => {
      const paypal = payPalWithCapture();
      paypal.request.mockRejectedValue(new Error('PayPal get order failed: 0 NETWORK_ERROR'));
      const { deps, writes } = depsOf(cartWith(marked()), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toThrow(
        'PayPal get order failed: 0 NETWORK_ERROR',
      );
      expect(writes).toEqual([]);
    });
  });
});
