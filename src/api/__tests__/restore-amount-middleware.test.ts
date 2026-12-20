import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  restores: [] as unknown[][],
  finishRestore: () => {},
}));

vi.mock('../../workflows/paypal-checkout', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  restoreCollectionAmountOfCart: async (deps: unknown, cartId: string) => {
    state.restores.push([deps, cartId]);
    await new Promise<void>((resolve) => {
      state.finishRestore = resolve;
    });
  },
}));

type Handler = (req: unknown, res: unknown, next: () => void) => unknown;
type Route = { matcher: string; middlewares?: Handler[] };
let restoreMiddleware: Handler | undefined;

beforeAll(async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handlers are not exported, the config holds them untyped
  const { routes } = (await import('../middlewares.js')).default as unknown as { routes: Route[] };
  restoreMiddleware = routes.find((route) => route.matcher === '/store/carts/:id/line-items')?.middlewares?.[1];
});

beforeEach(() => {
  state.restores = [];
});

function call(statusCode: number) {
  const ended: unknown[][] = [];
  const res = {
    statusCode,
    end: (...args: unknown[]) => {
      ended.push(args);
      return res;
    },
  };
  const req = { params: { id: 'cart_1' }, scope: { resolve: (key: string) => key } };
  const next = vi.fn<() => void>();
  restoreMiddleware?.(req, res, next);
  return { res, ended, next };
}

describe('restore of the collection amount after a refused cart change', () => {
  it('passes an answer below 400 straight through without a restore', () => {
    const { res, ended, next } = call(200);

    expect(res.end('body', 'utf8')).toBe(res);
    expect([next.mock.calls.length, ended, state.restores]).toEqual([1, [['body', 'utf8']], []]);
  });

  it('holds back the end of a refusal until the restore is done and passes its arguments unchanged', async () => {
    const { res, ended } = call(400);
    const callback = vi.fn<() => void>();

    expect(res.end('{"type":"not_allowed"}', 'utf8', callback)).toBe(res);
    expect([ended, state.restores.map(([, cartId]) => cartId)]).toEqual([[], ['cart_1']]);

    state.finishRestore();
    await vi.waitFor(() => expect(ended).toEqual([['{"type":"not_allowed"}', 'utf8', callback]]));
  });

  it('runs one restore and ends once when the refusal is sent a second time while held back', async () => {
    const { res, ended } = call(400);

    res.end('first');
    res.end('second');
    state.finishRestore();
    await vi.waitFor(() => expect(ended).toEqual([['first']]));
    res.end('third');

    expect([ended, state.restores.length]).toEqual([[['first']], 1]);
  });
});
