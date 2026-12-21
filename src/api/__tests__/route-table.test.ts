import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../providers/paypal/_testing';
import { projectedRow } from '../../workflows/payment-links/_testing';
import type { Row } from '../../workflows/payment-links/_testing';
import { configModuleOf, providerEntryOf } from '../../workflows/paypal-checkout/_testing';
import {
  ORDER_PATH,
  capture,
  inMemoryLocking,
  isLockHeld,
  paypalOrder,
} from '../../workflows/paypal-reconciliation/_testing';
import middlewares from '../middlewares';

const heldSession: Row = {
  id: 'payses_1',
  provider_id: 'pp_paypal_paypal',
  data: { paypal_order_id: 'ORDER1', status: 'COMPLETED' },
};
const heldAtPayPal = { [ORDER_PATH]: { body: paypalOrder({ captures: [capture('COMPLETED')] }) } };
const CART_REFUSAL =
  'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again';

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void> | void;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handlers are not exported, the config holds them untyped
const { routes } = middlewares as unknown as {
  routes: { matcher: string; methods?: string[]; middlewares?: Handler[] }[];
};
const routeOf = (matcher: string, method: string) =>
  routes.find((route) => route.matcher === matcher && route.methods?.includes(method));

const rows = new Map<string, Row>();
type GraphQuery = { entity: string; fields: string[]; filters: { id: string } };
let graphCalls: GraphQuery[] = [];
const query = {
  graph: ({ entity, fields, filters }: GraphQuery) => {
    graphCalls.push({ entity, fields, filters });
    const row = rows.get(`${entity} ${filters.id}`);
    return Promise.resolve({ data: row ? [projectedRow(row, fields)] : [] });
  },
};
const heldCollection: Row = { cart: null, payment_sessions: [heldSession] };
const scope: Record<string, unknown> = {
  query,
  [ContainerRegistrationKeys.CONFIG_MODULE]: configModuleOf(providerEntryOf()),
};
const reqOf = (id?: string) => ({
  params: id === undefined ? {} : { id },
  scope: { resolve: (key: string) => scope[key] },
});
const resOf = () => {
  const res = { end: vi.fn<(chunk?: string) => unknown>() };
  return res;
};

const lockOfCartless = () => routeOf('/admin/payment-collections/:id/payment-sessions', 'POST')?.middlewares?.[0];
const cartReadOf = (id: string): GraphQuery => ({
  entity: 'payment_collection',
  fields: ['cart.id'],
  filters: { id },
});
async function locksOfCartless(id?: string) {
  const res = resOf();
  const locking = inMemoryLocking();
  const usedByRoute = { ...locking };
  // oxlint-disable-next-line vitest/no-restricted-vi-methods -- number and keys of the locks, spy on the real locking module
  const acquire = vi.spyOn(usedByRoute, 'acquire');
  // oxlint-disable-next-line vitest/no-restricted-vi-methods -- number and keys of the locks, spy on the real locking module
  const release = vi.spyOn(usedByRoute, 'release');
  scope['locking'] = usedByRoute;
  graphCalls = [];
  const key = `paypal:payment-collection:${id ?? ''}`;
  let heldDuringRoute = Promise.resolve(false);
  const next = vi.fn<() => void>(() => {
    heldDuringRoute = isLockHeld(locking, key);
    void heldDuringRoute.then(() => res.end('{}'));
  });
  await lockOfCartless()?.(reqOf(id), res, next);
  return {
    locks: {
      acquired: acquire.mock.calls.map(([keys]) => keys),
      heldDuringRoute: await heldDuringRoute,
      released: release.mock.calls.map(([keys]) => keys),
      heldAfter: await isLockHeld(locking, key),
    },
    graphCalls,
    next,
  };
}
const NO_LOCK = { acquired: [], heldDuringRoute: false, released: [], heldAfter: false };
const oneLockUntilAnswerOf = (key: string) => ({
  acquired: [key],
  heldDuringRoute: true,
  released: [key],
  heldAfter: false,
});

beforeEach(() => {
  rows.clear();
  scope['locking'] = inMemoryLocking();
  mockPayPal(heldAtPayPal);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('route table', () => {
  it.each([
    ['/admin/workflows-executions/:workflow_id/steps/success', 'POST', 1],
    ['/admin/workflows-executions/:workflow_id/steps/failure', 'POST', 1],
    ['/admin/workflows-executions/:workflow_id/run', 'POST', 1],
    ['/admin/payment-collections/:id/payment-sessions', 'POST', 2],
    ['/admin/payment-collections/:id/mark-as-paid', 'POST', 1],
    ['/admin/payment-collections/:id', 'DELETE', 2],
  ])('%s has exactly the methods of %s and %i middlewares', (matcher, method, count) => {
    const found = routes.filter((route) => route.matcher === matcher);
    expect(found.map((route) => [route.methods, route.middlewares?.length])).toEqual([[[method], count]]);
  });

  it('refuses to delete a payment collection while PayPal holds its payment, with the delete text', async () => {
    rows.set('payment_collection pc_1', heldCollection);
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];
    const next = vi.fn<() => void>();

    await expect(guard?.(reqOf('pc_1'), resOf(), next)).rejects.toThrow('so it cannot be deleted');
    expect(next).not.toHaveBeenCalled();
  });

  it('lets the delete of a payment collection through while PayPal holds no payment', async () => {
    mockPayPal({ [ORDER_PATH]: { body: paypalOrder({}, 'APPROVED') } });
    rows.set('payment_collection pc_1', heldCollection);
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];
    const next = vi.fn<() => void>();
    await guard?.(reqOf('pc_1'), resOf(), next);

    expect(next).toHaveBeenCalledOnce();
  });
});

describe('guards of cart changes and collections', () => {
  it('asks for an empty id when the request has none', async () => {
    rows.set('payment_collection ', heldCollection);
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];

    await expect(guard?.(reqOf(), resOf(), vi.fn<() => void>())).rejects.toThrow('so it cannot be deleted');
  });

  it.each(routes.filter((route) => route.middlewares?.length === 2 && route.matcher.startsWith('/store/carts')))(
    'guards $matcher as a cart with the id of the request and no text of its own',
    async (route) => {
      rows.set('cart cart_9', { completed_at: null, payment_collection: { payment_sessions: [heldSession] } });
      await expect(route.middlewares?.[0]?.(reqOf('cart_9'), resOf(), vi.fn<() => void>())).rejects.toThrow(
        CART_REFUSAL,
      );
    },
  );
});

describe('POST /admin/payment-collections', () => {
  it('refuses with a text that names the route and where new collections come from, not a workflow', () => {
    const refuse = routeOf('/admin/payment-collections', 'POST')?.middlewares?.[0];

    expect(() => refuse?.(reqOf(), resOf(), vi.fn<() => void>())).toThrow(
      'POST /admin/payment-collections is refused: new payment collections come from confirmed order changes or from abandoning a payment-link payment',
    );
  });
});

describe('POST /admin/payment-collections/:id/payment-sessions locking', () => {
  it('leaves a collection of a cart to Medusa, which locks the cart itself', async () => {
    rows.set('payment_collection pc_1', { cart: { id: 'cart_1' } });
    const { locks, graphCalls: read, next } = await locksOfCartless('pc_1');

    expect({ locks, read }).toEqual({ locks: NO_LOCK, read: [cartReadOf('pc_1')] });
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the completion lock of a collection without cart, for which Medusa locks nothing, until the answer', async () => {
    rows.set('payment_collection pc_2', { cart: null });
    const { locks, graphCalls: read, next } = await locksOfCartless('pc_2');

    expect({ locks, read }).toEqual({
      locks: oneLockUntilAnswerOf('paypal:payment-collection:pc_2'),
      read: [cartReadOf('pc_2'), cartReadOf('pc_2')],
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the lock of a collection that the query does not find', async () => {
    const { locks } = await locksOfCartless('pc_3');

    expect(locks).toEqual(oneLockUntilAnswerOf('paypal:payment-collection:pc_3'));
  });

  it('looks up an empty id when the request has none', async () => {
    const withoutCart = await locksOfCartless();
    rows.set('payment_collection ', { cart: { id: 'cart_1' } });
    const withCart = await locksOfCartless();

    expect([withoutCart.locks, withCart.locks]).toEqual([oneLockUntilAnswerOf('paypal:payment-collection:'), NO_LOCK]);
    expect([withoutCart.graphCalls, withCart.graphCalls]).toEqual([[cartReadOf(''), cartReadOf('')], [cartReadOf('')]]);
  });
});
