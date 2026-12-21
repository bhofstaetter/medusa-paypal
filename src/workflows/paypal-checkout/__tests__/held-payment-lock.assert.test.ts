import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';
import { describe, expect, it, vi } from 'vitest';

import { brokenAt, mockPayPal } from '../../../providers/paypal/_testing';
import { PayPalApiError, PayPalClient } from '../../../providers/paypal/client';
import { authorization, capture, inMemoryLocking, isLockHeld, paypalOrder } from '../../paypal-reconciliation/_testing';
import { assertPayPalHoldsNoPaymentOf } from '../index';
import { queryOf, session, type Session } from './held-payment-fixtures';

function depsOf(query: Pick<RemoteQueryFunction, 'graph'>, paypal: ReturnType<typeof payPalWith> | undefined) {
  const locking = inMemoryLocking();
  const lockKeys: string[] = [];
  const graph: RemoteQueryFunction['graph'] = async (queryOptions, options) => {
    const key = String(Reflect.get(queryOptions.filters ?? {}, 'id'));
    if (await isLockHeld(locking, key)) {
      lockKeys.push(key);
    }
    return query.graph(queryOptions, options);
  };
  const heldAfter = async (key: string) => isLockHeld(locking, key);
  return { deps: { query: { graph }, paypal, locking }, lockKeys, heldAfter };
}

const cartWith = (...sessions: Session[]) =>
  queryOf({ cart: [{ payment_collection: { payment_sessions: sessions } }] });

function payPalWith(payments: Parameters<typeof paypalOrder>[0]) {
  const order = paypalOrder(payments);
  return {
    request: vi.fn<(operation: string, method: 'GET', path: string) => Promise<typeof order>>(() =>
      Promise.resolve(order),
    ),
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

      const refusal = assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1');
      await expect(refusal).rejects.toMatchObject({ type: 'not_allowed', code: 'paypal_payment_held' });
      await expect(refusal).rejects.toThrow('PayPal already holds a payment for this cart');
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
      const { deps, lockKeys, heldAfter } = depsOf(cartWith(marked()), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect({ lockKeys, heldAfter: await heldAfter('cart_1') }).toEqual({ lockKeys: ['cart_1'], heldAfter: false });
      const schema: unknown = expect.any(z.ZodObject);
      expect(paypal.request).toHaveBeenCalledExactlyOnceWith('get order', 'GET', '/v2/checkout/orders/ORDER1', {
        schema,
      });
    });

    it('accepts the change but keeps the mark, so the next change asks PayPal again and refuses once a capture whose answer timed out landed', async () => {
      const query = cartWith(marked());
      await expect(
        assertPayPalHoldsNoPaymentOf(depsOf(query, payPalWithCapture()).deps, 'cart', 'cart_1'),
      ).resolves.toBeUndefined();

      const after = depsOf(query, payPalWithCapture('COMPLETED'));
      await expect(assertPayPalHoldsNoPaymentOf(after.deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect({ lockKeys: after.lockKeys, heldAfter: await after.heldAfter('cart_1') }).toEqual({
        lockKeys: ['cart_1'],
        heldAfter: false,
      });
    });

    it('checks under the lock a session whose mark v0.3.0 cleared with null, as a capture whose answer was lost could land after it', async () => {
      const paypal = payPalWithCapture('COMPLETED');
      const cleared = session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED', payment_requested_at: null } });
      const { deps, lockKeys, heldAfter } = depsOf(cartWith(cleared), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect({ lockKeys, heldAfter: await heldAfter('cart_1') }).toEqual({ lockKeys: ['cart_1'], heldAfter: false });
    });

    it('decides on the sessions read under the lock, after a charge that held it has ended', async () => {
      const rows = [[marked()], [session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED' } })]];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph
      const query = {
        graph: () => Promise.resolve({ data: [{ payment_collection: { payment_sessions: rows.shift() } }] }),
      } as unknown as Pick<RemoteQueryFunction, 'graph'>;
      const paypal = payPalWithCapture('COMPLETED');
      const { deps, lockKeys, heldAfter } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect({ lockKeys, heldAfter: await heldAfter('cart_1') }).toEqual({ lockKeys: ['cart_1'], heldAfter: false });
      expect(paypal.request).not.toHaveBeenCalled();
    });

    it('takes the lock as soon as one session is marked, whatever the others are', async () => {
      const unmarked = session({ id: 'payses_2', data: { paypal_order_id: 'ORDER2', status: 'APPROVED' } });
      const { deps, lockKeys, heldAfter } = depsOf(cartWith(unmarked, marked()), payPalWithCapture());

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect({ lockKeys, heldAfter: await heldAfter('cart_1') }).toEqual({ lockKeys: ['cart_1'], heldAfter: false });
    });

    it('takes no lock for a session of another provider, whatever its data says', async () => {
      const other = { ...marked(), provider_id: 'pp_system_default' };
      const { deps, lockKeys } = depsOf(cartWith(other), payPalWithCapture('COMPLETED'));

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual([]);
      await deps.locking.acquire('cart_1', { ownerId: 'cart-completion' });
      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
    });

    it('skips an empty session entry instead of failing on it', async () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the query may answer null for a session
      const query = cartWith(null as unknown as Session, marked());
      const { deps, lockKeys, heldAfter } = depsOf(query, payPalWithCapture());

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect({ lockKeys, heldAfter: await heldAfter('cart_1') }).toEqual({ lockKeys: ['cart_1'], heldAfter: false });
    });

    it('gives up waiting for the lock after 30 seconds, not before and not never', async () => {
      vi.useFakeTimers();
      try {
        const { deps } = depsOf(cartWith(marked()), payPalWithCapture());
        await deps.locking.acquire('cart_1', { ownerId: 'cart-completion' });
        let outcome: unknown;
        void assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1').catch((error: unknown) => {
          outcome = error;
        });

        await vi.advanceTimersByTimeAsync(29_000);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(outcome).toMatchObject({ message: 'Failed to acquire lock for key "cart_1"' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses a new payment session without lock while PayPal holds the money', async () => {
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });
      const paypal = payPalWithCapture('PENDING');
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(lockKeys).toEqual([]);
      await deps.locking.acquire('pay_col_1', { ownerId: 'cart-completion' });
      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
    });

    it('accepts a new payment session without lock and leaves the mark to the session it replaces, which Medusa deletes under its cart lock', async () => {
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });
      const paypal = payPalWithCapture();
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).resolves.toBeUndefined();
      expect({ lockKeys, reads: paypal.request.mock.calls.length }).toEqual({ lockKeys: [], reads: 1 });
      await deps.locking.acquire('pay_col_1', { ownerId: 'cart-completion' });
      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).resolves.toBeUndefined();
    });

    it('accepts the change like deletePayment when PayPal answers 404 for an order it no longer knows, e.g. one it let expire unpaid', async () => {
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

    it('refuses the change when PayPal cannot be asked', async () => {
      const paypal = payPalWithCapture();
      paypal.request.mockRejectedValue(new Error('PayPal get order failed: 0 NETWORK_ERROR'));
      const { deps } = depsOf(cartWith(marked()), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toThrow(
        'PayPal get order failed: 0 NETWORK_ERROR',
      );
    });
  });
});

describe('assertPayPalHoldsNoPaymentOf with a PayPal answer that does not have the shape it reads', () => {
  it('refuses the change when PayPal lists a capture without status', async () => {
    const captureStatus = ['purchase_units', 0, 'payments', 'captures', 0, 'status'];
    mockPayPal({
      'GET /v2/checkout/orders/ORDER1': {
        body: brokenAt(paypalOrder({ captures: [capture('COMPLETED')] }), captureStatus),
      },
    });
    const deps = { ...depsOf(cartWith(marked()), undefined).deps, paypal: new PayPalClient('id', 'secret', 'sandbox') };

    await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toThrow(
      'PayPal get order failed: 200 INVALID_RESPONSE_BODY',
    );
  });
});
