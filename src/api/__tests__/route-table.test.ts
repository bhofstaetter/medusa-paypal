import { beforeEach, describe, expect, it, vi } from 'vitest';

import middlewares from '../middlewares';

const state = vi.hoisted(() => ({
  graphCalls: [] as unknown[],
  cartId: undefined as string | undefined,
  locked: [] as unknown[],
  held: [] as unknown[],
  noCollection: false,
}));

vi.mock('../../workflows/paypal-checkout', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withCompletionOfCollectionLocked: async (deps: unknown, id: string, change: () => Promise<unknown>) => {
    state.locked.push([deps, id]);
    await change();
  },
  payPalClientOf: () => ({}),
  assertPayPalHoldsNoPaymentOf: async (...args: unknown[]) => {
    state.held.push(args.slice(1));
  },
}));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void> | void;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handlers are not exported, the config holds them untyped
const { routes } = middlewares as unknown as {
  routes: { matcher: string; methods?: string[]; middlewares?: Handler[] }[];
};
const routeOf = (matcher: string, method: string) =>
  routes.find((route) => route.matcher === matcher && route.methods?.includes(method));

const query = {
  graph: async (args: unknown) => {
    state.graphCalls.push(args);
    return { data: state.noCollection ? [] : [state.cartId === undefined ? {} : { cart: { id: state.cartId } }] };
  },
};
const locking = {};
const reqOf = (id?: string) => ({
  params: id === undefined ? {} : { id },
  scope: { resolve: (key: string) => ({ query, locking })[key] },
});
const resOf = () => {
  const res = { end: vi.fn<(chunk?: string) => unknown>() };
  return res;
};

const lockOfCartless = () => routeOf('/admin/payment-collections/:id/payment-sessions', 'POST')?.middlewares?.[0];

beforeEach(() => {
  state.graphCalls = [];
  state.cartId = undefined;
  state.locked = [];
  state.held = [];
  state.noCollection = false;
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
    await guard?.(reqOf('pc_1'), resOf(), next);

    expect(state.held).toEqual([['payment_collection', 'pc_1', expect.stringContaining('so it cannot be deleted')]]);
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('guards of cart changes and collections', () => {
  it('asks for an empty id when the request has none', async () => {
    const guard = routeOf('/admin/payment-collections/:id', 'DELETE')?.middlewares?.[1];
    await guard?.(reqOf(), resOf(), vi.fn<() => void>());

    expect(state.held).toEqual([['payment_collection', '', expect.stringContaining('so it cannot be deleted')]]);
  });

  it.each(routes.filter((route) => route.middlewares?.length === 2 && route.matcher.startsWith('/store/carts')))(
    'guards $matcher as a cart with the id of the request and no text of its own',
    async (route) => {
      await route.middlewares?.[0]?.(reqOf('cart_9'), resOf(), vi.fn<() => void>());

      expect(state.held).toEqual([['cart', 'cart_9', undefined]]);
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

    expect(state.graphCalls).toEqual([{ entity: 'payment_collection', fields: ['cart.id'], filters: { id: 'pc_1' } }]);
    expect(state.locked).toEqual([]);
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the completion lock of a collection without cart until the answer', async () => {
    const res = resOf();
    const next = vi.fn<() => void>(() => {
      setTimeout(() => res.end('{}'), 5);
    });
    const run = lockOfCartless()?.(reqOf('pc_2'), res, next);
    await run;

    expect(state.graphCalls).toEqual([{ entity: 'payment_collection', fields: ['cart.id'], filters: { id: 'pc_2' } }]);
    expect(state.locked).toEqual([[{ query, locking }, 'pc_2']]);
    expect(next).toHaveBeenCalledOnce();
  });

  it('holds the lock of a collection that the query does not find', async () => {
    state.noCollection = true;
    const res = resOf();
    await lockOfCartless()?.(reqOf('pc_3'), res, () => {
      setTimeout(() => res.end('{}'), 5);
    });

    expect(state.locked).toEqual([[{ query, locking }, 'pc_3']]);
  });

  it('looks up an empty id when the request has none', async () => {
    const res = resOf();
    await lockOfCartless()?.(reqOf(), res, () => {
      setTimeout(() => res.end('{}'), 5);
    });

    expect(state.graphCalls).toEqual([{ entity: 'payment_collection', fields: ['cart.id'], filters: { id: '' } }]);
  });
});
