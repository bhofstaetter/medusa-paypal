import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import { inMemoryLocking, isLockHeld } from '../../paypal-reconciliation/_testing';
import { restoreCollectionAmountOfCart } from '../index';
import { queryOf, session } from './held-payment-fixtures';

const UNDER_CART_LOCK = ' under lock cart_1';

const restoreDeps = (query: Pick<RemoteQueryFunction, 'graph'>) => {
  const events: string[] = [];
  const locking = inMemoryLocking();
  const lockState = async () => ((await isLockHeld(locking, 'cart_1')) ? UNDER_CART_LOCK : '');
  const graph: RemoteQueryFunction['graph'] = async (queryOptions, options) => {
    events.push(`read ${[queryOptions.fields].flat().join(',')}${await lockState()}`);
    return query.graph(queryOptions, options);
  };
  const payment = {
    updatePaymentCollections: vi.fn<(id: string, data: object) => Promise<unknown>>(async (id, data) => {
      events.push(`update ${id} ${JSON.stringify(data)}${await lockState()}`);
      return {};
    }),
  };
  const logger = { error: vi.fn<(message: string) => void>() };
  const deps = { query: { graph }, locking, payment, logger };
  return { deps, events, locking, payment, logger };
};

const failuresWithCartLockHeldElsewhere = async (query: Pick<RemoteQueryFunction, 'graph'>) => {
  const { deps, locking, logger } = restoreDeps(query);
  await locking.acquire('cart_1', { ownerId: 'cart-workflow' });
  vi.useFakeTimers();
  try {
    const restored = restoreCollectionAmountOfCart(deps, 'cart_1');
    await vi.advanceTimersByTimeAsync(2500);
    await restored;
  } finally {
    vi.useRealTimers();
  }
  return logger.error.mock.calls;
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
    const { deps, events, locking, logger } = restoreDeps(raisedCart);

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect({ events, logged: logger.error.mock.calls, heldAfter: await isLockHeld(locking, 'cart_1') }).toEqual({
      events: [
        `read ${PAYPAL_SESSIONS}`,
        `read ${AMOUNTS}`,
        `read ${AMOUNTS}${UNDER_CART_LOCK}`,
        `update pay_col_1 ${JSON.stringify({ amount: raw('110') })}${UNDER_CART_LOCK}`,
      ],
      logged: [],
      heldAfter: false,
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
    const { deps, events, locking } = restoreDeps(queryOf({ cart: [cart] }));

    await restoreCollectionAmountOfCart(deps, 'cart_1');

    expect(events.filter((event) => event.startsWith('read') && event.endsWith(UNDER_CART_LOCK))).toHaveLength(locks);
    expect(await isLockHeld(locking, 'cart_1')).toBe(false);
    expect(await failuresWithCartLockHeldElsewhere(queryOf({ cart: [cart] }))).toHaveLength(locks);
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
      events.filter((event) => !event.startsWith('read') || event.endsWith(UNDER_CART_LOCK)),
      payment.updatePaymentCollections.mock.calls,
      logger.error.mock.calls,
    ]).toEqual([[], [], []]);
    expect(await failuresWithCartLockHeldElsewhere(queryOf(rows))).toEqual([]);
  });

  it("gives up within Medusa's 2 s when the cart lock stays busy, writes nothing and logs it", async () => {
    const { deps, locking, payment, logger } = restoreDeps(raisedCart);
    await locking.acquire('cart_1', { ownerId: 'cart-workflow' });
    vi.useFakeTimers();
    const restored = restoreCollectionAmountOfCart(deps, 'cart_1');
    await vi.advanceTimersByTimeAsync(2500);
    vi.useRealTimers();

    await expect(restored).resolves.toBeUndefined();
    expect([payment.updatePaymentCollections.mock.calls, logger.error.mock.calls]).toEqual([
      [],
      [
        [
          '[paypal] payment collection amount of cart cart_1 not set back to the cart total: Error: Failed to acquire lock for key "cart_1"',
        ],
      ],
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
