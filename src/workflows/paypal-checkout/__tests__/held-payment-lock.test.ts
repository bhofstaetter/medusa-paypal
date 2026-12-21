import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import { PayPalApiError } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { authorization, capture, paypalOrder } from '../../paypal-reconciliation/_testing';
import { assertPayPalHoldsNoPaymentOf, restoreCollectionAmountOfCart } from '../index';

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
  return {
    graph: ({ entity, filters }: { entity: string; filters?: object }) =>
      Promise.resolve({ data: rows[`${entity} ${JSON.stringify(filters)}`] ?? rows[entity] ?? [] }),
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

function depsOf(query: Pick<RemoteQueryFunction, 'graph'>, paypal: ReturnType<typeof payPalWith> | undefined) {
  const lockKeys: string[] = [];
  const locking = {
    acquire: (key: string | string[]) => Promise.resolve(void lockKeys.push(String(key))),
    release: () => Promise.resolve(true),
  };
  return { deps: { query, paypal, locking }, lockKeys };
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
    request: vi.fn<(operation: string, method: 'GET', path: string) => Promise<PayPalOrder>>(() =>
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
      const { deps, lockKeys } = depsOf(cartWith(marked()), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(lockKeys).toEqual(['cart_1']);
      expect(paypal.request).toHaveBeenCalledExactlyOnceWith('get order', 'GET', '/v2/checkout/orders/ORDER1');
    });

    // A capture whose answer timed out can still land at PayPal after this check; the kept mark makes the next change
    // and deletePayment ask PayPal again
    it('accepts the change but keeps the mark, and refuses the next change once the late capture landed', async () => {
      const query = cartWith(marked());
      await expect(
        assertPayPalHoldsNoPaymentOf(depsOf(query, payPalWithCapture()).deps, 'cart', 'cart_1'),
      ).resolves.toBeUndefined();

      const after = depsOf(query, payPalWithCapture('COMPLETED'));
      await expect(assertPayPalHoldsNoPaymentOf(after.deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(after.lockKeys).toEqual(['cart_1']);
    });

    // v0.3.0 cleared the mark with null after a check, and a capture whose answer was lost could land after it
    it('checks a session whose mark an earlier version cleared under the lock', async () => {
      const paypal = payPalWithCapture('COMPLETED');
      const cleared = session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED', payment_requested_at: null } });
      const { deps, lockKeys } = depsOf(cartWith(cleared), paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).rejects.toMatchObject({
        code: 'paypal_payment_held',
      });
      expect(lockKeys).toEqual(['cart_1']);
    });

    it('decides on the sessions read under the lock, after a charge that held it has ended', async () => {
      const rows = [[marked()], [session({ data: { paypal_order_id: 'ORDER1', status: 'APPROVED' } })]];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph
      const query = {
        graph: () => Promise.resolve({ data: [{ payment_collection: { payment_sessions: rows.shift() } }] }),
      } as unknown as Pick<RemoteQueryFunction, 'graph'>;
      const paypal = payPalWithCapture('COMPLETED');
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual(['cart_1']);
      expect(paypal.request).not.toHaveBeenCalled();
    });

    it('takes the lock as soon as one session is marked, whatever the others are', async () => {
      const unmarked = session({ id: 'payses_2', data: { paypal_order_id: 'ORDER2', status: 'APPROVED' } });
      const { deps, lockKeys } = depsOf(cartWith(unmarked, marked()), payPalWithCapture());

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual(['cart_1']);
    });

    it('takes no lock for a session of another provider, whatever its data says', async () => {
      const other = { ...marked(), provider_id: 'pp_system_default' };
      const { deps, lockKeys } = depsOf(cartWith(other), payPalWithCapture('COMPLETED'));

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual([]);
    });

    it('skips an empty session entry instead of failing on it', async () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the query may answer null for a session
      const query = cartWith(null as unknown as Session, marked());
      const { deps, lockKeys } = depsOf(query, payPalWithCapture());

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'cart', 'cart_1')).resolves.toBeUndefined();
      expect(lockKeys).toEqual(['cart_1']);
    });

    it('gives up waiting for the lock after 30 seconds, not before and not never', async () => {
      vi.useFakeTimers();
      try {
        const taken = new Error('taken');
        const { deps } = depsOf(cartWith(marked()), payPalWithCapture());
        const locking = { acquire: async () => Promise.reject(taken), release: () => Promise.resolve(true) };
        let outcome: unknown;
        void assertPayPalHoldsNoPaymentOf({ ...deps, locking }, 'cart', 'cart_1').catch((error: unknown) => {
          outcome = error;
        });

        await vi.advanceTimersByTimeAsync(29_000);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(outcome).toBe(taken);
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
    });

    // Medusa deletes the marked session under its cart lock, and deletePayment asks PayPal again
    it('accepts a new payment session without lock and leaves the mark to the session it replaces', async () => {
      const query = queryOf({ payment_collection: [{ payment_sessions: [marked()] }] });
      const paypal = payPalWithCapture();
      const { deps, lockKeys } = depsOf(query, paypal);

      await expect(assertPayPalHoldsNoPaymentOf(deps, 'payment_collection', 'pay_col_1')).resolves.toBeUndefined();
      expect({ lockKeys, reads: paypal.request.mock.calls.length }).toEqual({ lockKeys: [], reads: 1 });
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

const restoreDeps = (query: Pick<RemoteQueryFunction, 'graph'>) => {
  const events: string[] = [];
  const graph = query.graph.bind(query);
  const recorded = {
    graph: async (args: { entity: string; fields: string[]; filters?: object }) => {
      events.push(`read ${args.fields.join(',')}`);
      return graph(args);
    },
  };
  const locking = {
    acquire: vi.fn<(key: string | string[]) => Promise<void>>((key) =>
      Promise.resolve(void events.push(`lock ${String(key)}`)),
    ),
    release: () => {
      events.push('release');
      return Promise.resolve(true);
    },
  };
  const payment = {
    updatePaymentCollections: vi.fn<(id: string, data: object) => Promise<unknown>>((id, data) => {
      events.push(`update ${id} ${JSON.stringify(data)}`);
      return Promise.resolve({});
    }),
  };
  const logger = { error: vi.fn<(message: string) => void>() };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub fills only graph, which the function uses
  const deps = { query: recorded as unknown as typeof query, locking, payment, logger };
  return { deps, events, locking, payment, logger };
};

const PAYPAL_SESSIONS = 'payment_collection.payment_sessions.provider_id';
const AMOUNTS = 'total,raw_total,payment_collection.id,payment_collection.raw_amount';
const raw = (value: string) => ({ value, precision: 20 });

const answersInOrderRepeatingTheLast = (...answers: Record<string, unknown>[][]) => {
  const rows = [...answers];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub fills only graph
  return {
    graph: () => Promise.resolve({ data: rows.length > 1 ? rows.shift() : (rows[0] ?? []) }),
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
};

describe('restoreCollectionAmountOfCart', () => {
  const raisedCart = queryOf({
    cart: [
      {
        raw_total: raw('110'),
        payment_collection: { id: 'pay_col_1', raw_amount: raw('210'), payment_sessions: [session()] },
      },
    ],
  });
  it('reads without the lock first, then reads again and writes raw_total under the cart lock', async () => {
    const { deps, events, logger } = restoreDeps(raisedCart);

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect({ events, logged: logger.error.mock.calls }).toEqual({
      events: [
        `read ${PAYPAL_SESSIONS}`,
        `read ${AMOUNTS}`,
        'lock cart_1',
        `read ${AMOUNTS}`,
        `update pay_col_1 ${JSON.stringify({ amount: raw('110') })}`,
        'release',
      ],
      logged: [],
    });
  });

  it('reads no totals and takes no lock for a cart without a PayPal session', async () => {
    const { deps, events, payment } = restoreDeps(
      queryOf({
        cart: [
          {
            raw_total: raw('110'),
            payment_collection: {
              id: 'pay_col_1',
              raw_amount: raw('210'),
              payment_sessions: [session({ provider_id: 'pp_system_default' })],
            },
          },
        ],
      }),
    );

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect([events, payment.updatePaymentCollections.mock.calls]).toEqual([[`read ${PAYPAL_SESSIONS}`], []]);
  });

  const withPayPalSession = { payment_collection: { payment_sessions: [session()] } };
  const raised = {
    raw_total: raw('110'),
    payment_collection: { id: 'pay_col_1', raw_amount: raw('210'), payment_sessions: [session()] },
  };

  it.each<[string, ...Record<string, unknown>[][]]>([
    ['a cart that is gone at the second read', [withPayPalSession], []],
    ['a collection that is gone at the second read', [withPayPalSession], [{ raw_total: raw('110') }]],
    ['a cart that is gone under the lock', [withPayPalSession], [raised], []],
    ['a collection that is gone under the lock', [withPayPalSession], [raised], [{ raw_total: raw('110') }]],
  ])('changes nothing and logs nothing for %s', async (_name, ...answers) => {
    const { deps, payment, logger } = restoreDeps(answersInOrderRepeatingTheLast(...answers));

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect([payment.updatePaymentCollections.mock.calls, logger.error.mock.calls]).toEqual([[], []]);
  });

  it('asks every read for the cart of the request only', async () => {
    const otherCartWithoutPayPalOrChange = {
      raw_total: raw('999'),
      payment_collection: {
        id: 'pay_col_2',
        raw_amount: raw('999'),
        payment_sessions: [session({ provider_id: 'pp_system_default' })],
      },
    };
    const { deps, payment } = restoreDeps(
      queryOf({ cart: [otherCartWithoutPayPalOrChange], 'cart {"id":"cart_1"}': [raised] }),
    );

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect(payment.updatePaymentCollections.mock.calls).toEqual([['pay_col_1', { amount: raw('110') }]]);
  });

  it.each([
    ['PayPal session next to another one', [session({ provider_id: 'pp_system_default' }), session()], 1],
    ['collection without sessions', [], 0],
    ['empty session entry next to a PayPal one', [null, session()], 1],
  ])('takes the lock for a %s only when a PayPal session is there', async (_name, sessions, locks) => {
    const cart = { ...raised, payment_collection: { ...raised.payment_collection, payment_sessions: sessions } };
    const { deps, locking } = restoreDeps(queryOf({ cart: [cart] }));

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect(locking.acquire.mock.calls).toHaveLength(locks);
  });

  it.each([
    ['an unknown cart', {}],
    [
      'a collection that asks the cart total',
      {
        cart: [
          {
            raw_total: raw('110'),
            payment_collection: { id: 'pay_col_1', raw_amount: raw('110'), payment_sessions: [session()] },
          },
        ],
      },
    ],
    ['a cart without a collection', { cart: [{ raw_total: raw('110'), payment_collection: null }] }],
  ])('takes no lock and changes nothing for %s', async (_name, rows) => {
    const { deps, events, payment, logger } = restoreDeps(queryOf(rows));

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect([
      events.filter((event) => !event.startsWith('read')),
      payment.updatePaymentCollections.mock.calls,
      logger.error.mock.calls,
    ]).toEqual([[], [], []]);
  });

  it("gives up within Medusa's 2 s when the cart lock stays busy, writes nothing and logs it", async () => {
    const { deps, locking, payment, logger } = restoreDeps(raisedCart);
    locking.acquire.mockRejectedValue(new Error('taken'));
    vi.useFakeTimers();
    const restored = restoreCollectionAmountOfCart(deps, 'cart_1');
    await vi.advanceTimersByTimeAsync(2500);
    vi.useRealTimers();

    await expect(restored).resolves.toBeUndefined();
    expect([payment.updatePaymentCollections.mock.calls, logger.error.mock.calls]).toEqual([
      [],
      [['[paypal] payment collection amount of cart cart_1 not set back to the cart total: Error: taken']],
    ]);
  });

  it('logs instead of throwing when the update fails, as the answer is already sent', async () => {
    const { deps, payment, logger } = restoreDeps(raisedCart);
    payment.updatePaymentCollections.mockRejectedValue(new Error('database gone'));

    await expect(restoreCollectionAmountOfCart(deps, 'cart_1')).resolves.toBeUndefined();
    expect(logger.error.mock.calls).toEqual([
      ['[paypal] payment collection amount of cart cart_1 not set back to the cart total: Error: database gone'],
    ]);
  });
});
