import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../providers/paypal/_testing';
import { configModuleOf, providerEntryOf } from '../../workflows/paypal-checkout/_testing';
import { ORDER_PATH, capture, paypalOrder } from '../../workflows/paypal-reconciliation/_testing';
import middlewares from '../middlewares';

const state = {
  graphCalls: [] as unknown[],
  cartId: undefined as string | undefined,
  locks: [] as string[],
  noCollection: false,
};

const heldSession = {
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

const query = {
  graph: (args: unknown) => {
    state.graphCalls.push(args);
    const cart = state.cartId === undefined ? {} : { cart: { id: state.cartId } };
    const row = { ...cart, payment_sessions: [heldSession], payment_collection: { payment_sessions: [heldSession] } };
    return Promise.resolve({ data: state.noCollection ? [] : [row] });
  },
};
const locking = {
  acquire: (key: string) => Promise.resolve(void state.locks.push(`acquire ${key}`)),
  release: (key: string) => Promise.resolve(!!state.locks.push(`release ${key}`)),
};
const scope: Record<string, unknown> = {
  query,
  locking,
  [ContainerRegistrationKeys.CONFIG_MODULE]: configModuleOf(providerEntryOf()),
};
const reqOf = (id?: string) => ({
  params: id === undefined ? {} : { id },
  scope: { resolve: (key: string) => scope[key] },
});
const sessionsQueryOf = (entity: string, id: string) =>
  entity === 'cart'
    ? {
        entity,
        fields: [
          'completed_at',
          'payment_collection.payment_sessions.id',
          'payment_collection.payment_sessions.provider_id',
          'payment_collection.payment_sessions.data',
        ],
        filters: { id },
      }
    : {
        entity,
        fields: ['cart.completed_at', 'payment_sessions.id', 'payment_sessions.provider_id', 'payment_sessions.data'],
        filters: { id },
      };
const cartIdQueryOf = (id: string) => ({ entity: 'payment_collection', fields: ['cart.id'], filters: { id } });
const resOf = () => {
  const res = { end: vi.fn<(chunk?: string) => unknown>() };
  return res;
};

const lockOfCartless = () => routeOf('/admin/payment-collections/:id/payment-sessions', 'POST')?.middlewares?.[0];

beforeEach(() => {
  state.graphCalls = [];
  state.cartId = undefined;
  state.locks = [];
  state.noCollection = false;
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
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];
    const next = vi.fn<() => void>();

    await expect(guard?.(reqOf('pc_1'), resOf(), next)).rejects.toThrow('so it cannot be deleted');
    expect(state.graphCalls).toEqual([sessionsQueryOf('payment_collection', 'pc_1')]);
    expect(next).not.toHaveBeenCalled();
  });

  it('lets the delete of a payment collection through while PayPal holds no payment', async () => {
    mockPayPal({ [ORDER_PATH]: { body: paypalOrder({}, 'APPROVED') } });
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];
    const next = vi.fn<() => void>();
    await guard?.(reqOf('pc_1'), resOf(), next);

    expect(next).toHaveBeenCalledOnce();
  });
});

describe('guards of cart changes and collections', () => {
  it('asks for an empty id when the request has none', async () => {
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];

    await expect(guard?.(reqOf(), resOf(), vi.fn<() => void>())).rejects.toThrow('so it cannot be deleted');
    expect(state.graphCalls).toEqual([sessionsQueryOf('payment_collection', '')]);
  });

  it.each(routes.filter((route) => route.middlewares?.length === 2 && route.matcher.startsWith('/store/carts')))(
    'guards $matcher as a cart with the id of the request and no text of its own',
    async (route) => {
      await expect(route.middlewares?.[0]?.(reqOf('cart_9'), resOf(), vi.fn<() => void>())).rejects.toThrow(
        CART_REFUSAL,
      );
      expect(state.graphCalls).toEqual([sessionsQueryOf('cart', 'cart_9')]);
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
    state.cartId = 'cart_1';
    const next = vi.fn<() => void>();
    await lockOfCartless()?.(reqOf('pc_1'), resOf(), next);

    expect(state.graphCalls).toEqual([cartIdQueryOf('pc_1')]);
    expect(state.locks).toEqual([]);
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the completion lock of a collection without cart until the answer', async () => {
    const res = resOf();
    const next = vi.fn<() => void>(() => {
      setTimeout(() => res.end('{}'), 5);
    });
    const run = lockOfCartless()?.(reqOf('pc_2'), res, next);
    await run;

    expect(state.graphCalls).toEqual([cartIdQueryOf('pc_2'), cartIdQueryOf('pc_2')]);
    expect(state.locks).toEqual(['acquire paypal:payment-collection:pc_2', 'release paypal:payment-collection:pc_2']);
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the lock of a collection that the query does not find', async () => {
    state.noCollection = true;
    const res = resOf();
    await lockOfCartless()?.(reqOf('pc_3'), res, () => {
      setTimeout(() => res.end('{}'), 5);
    });

    expect(state.locks).toEqual(['acquire paypal:payment-collection:pc_3', 'release paypal:payment-collection:pc_3']);
  });

  it('looks up an empty id when the request has none', async () => {
    const res = resOf();
    await lockOfCartless()?.(reqOf(), res, () => {
      setTimeout(() => res.end('{}'), 5);
    });

    expect(state.graphCalls).toEqual([cartIdQueryOf(''), cartIdQueryOf('')]);
  });
});
