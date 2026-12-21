import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { lockingOf } from '../../workflows/paypal-reconciliation/_testing';

const state = {
  restores: [] as unknown[],
  endError: undefined as Error | undefined,
  finishRestore: () => {},
  restoreDone: Promise.resolve(),
  carts: new Map<string, object>(),
  collectionAmounts: new Map<string, unknown>(),
};

const query = {
  graph: async ({ filters }: { filters: { id: string } }) => {
    state.restores.push(filters.id);
    await state.restoreDone;
    const cart = state.carts.get(filters.id);
    return { data: cart ? [cart] : [] };
  },
};
const payment = {
  updatePaymentCollections: (id: string, { amount }: { amount: unknown }) =>
    Promise.resolve(void state.collectionAmounts.set(id, amount)),
};

const logger = { error: vi.fn<(message: string) => void>() };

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
  state.endError = undefined;
  state.restoreDone = new Promise<void>((resolve) => {
    state.finishRestore = resolve;
  });
  state.carts = new Map();
  state.collectionAmounts = new Map();
});

function call(statusCode: number, params: Record<string, string> = { id: 'cart_1' }) {
  const ended: unknown[][] = [];
  const headers = new Map<string, unknown>([['content-length', '22']]);
  const res = {
    statusCode,
    getHeaders: () => Object.fromEntries(headers),
    getHeaderNames: () => [...headers.keys()],
    setHeader: (name: string, value: unknown) => headers.set(name, value),
    removeHeader: (name: string) => headers.delete(name),
    end: (...args: unknown[]) => {
      if (state.endError) {
        throw state.endError;
      }
      ended.push([...args, res.statusCode, Object.fromEntries(headers)]);
      return res;
    },
  };
  const req = {
    params,
    scope: { resolve: (key: string) => ({ logger, query, payment, locking: lockingOf() })[key] ?? key },
  };
  const next = vi.fn<() => void>();
  restoreMiddleware?.(req, res, next);
  return { res, ended, next };
}

describe('restore of the collection amount after a refused cart change', () => {
  it('restores the amount of an empty cart id when the request has none, and skips headers without a value', async () => {
    state.carts.set('', {
      total: 30,
      raw_total: 30,
      payment_collection: { id: 'paycol_1', raw_amount: 40, payment_sessions: [{ provider_id: 'pp_paypal_paypal' }] },
    });
    const { res, ended } = call(400, {});
    res.getHeaders = () => ({ 'content-length': '22', etag: undefined });

    res.end('x');
    state.finishRestore();

    await vi.waitFor(() => expect(ended).toStrictEqual([['x', 400, { 'content-length': '22' }]]));
    expect(state.collectionAmounts).toEqual(new Map([['paycol_1', 30]]));
  });

  it('passes an answer below 400 straight through without a restore', () => {
    const { res, ended, next } = call(200);

    expect(res.end('body', 'utf8')).toBe(res);
    expect([next.mock.calls.length, ended, state.restores]).toEqual([
      1,
      [['body', 'utf8', 200, { 'content-length': '22' }]],
      [],
    ]);
  });

  it('holds back the end of a refusal until the restore is done and passes its arguments unchanged', async () => {
    const { res, ended } = call(400);
    const callback = vi.fn<() => void>();

    expect(res.end('{"type":"not_allowed"}', 'utf8', callback)).toBe(res);
    expect([ended, state.restores]).toEqual([[], ['cart_1']]);

    state.finishRestore();
    await vi.waitFor(() =>
      expect(ended).toEqual([['{"type":"not_allowed"}', 'utf8', callback, 400, { 'content-length': '22' }]]),
    );
  });

  it('runs one restore and ends once when the refusal is sent a second time while held back', async () => {
    const { res, ended } = call(400);

    res.end('first');
    res.end('second');
    state.finishRestore();
    await vi.waitFor(() => expect(ended).toEqual([['first', 400, { 'content-length': '22' }]]));
    res.end('third');

    expect([ended, state.restores.length]).toEqual([[['first', 400, { 'content-length': '22' }]], 1]);
  });

  // Medusa's error handler sets status and headers of a second answer before its end; the held first answer keeps its own
  it('ends the held refusal with its own status and headers when a second answer changes them meanwhile', async () => {
    const { res, ended } = call(400);

    res.end('first');
    res.statusCode = 500;
    res.setHeader('content-length', '99');
    res.setHeader('etag', 'W/"second"');
    res.end('second');
    state.finishRestore();

    await vi.waitFor(() => expect(ended).toEqual([['first', 400, { 'content-length': '22' }]]));
  });

  it('ends without the held body when a later answer already wrote its head', async () => {
    const { res, ended } = call(400);

    res.end('first');
    res.statusCode = 500;
    const sent = new TypeError('ERR_HTTP_HEADERS_SENT');
    Object.assign(res, {
      headersSent: true,
      removeHeader: () => {
        throw sent;
      },
    });
    state.finishRestore();

    await vi.waitFor(() => expect(ended).toEqual([[500, { 'content-length': '22' }]]));
  });

  it('logs instead of rejecting when the held end throws', async () => {
    const { res } = call(400);
    state.endError = new TypeError('socket gone');

    res.end('first');
    state.finishRestore();

    await vi.waitFor(() =>
      expect(logger.error.mock.calls).toEqual([
        ['[paypal] answer of a refused change of cart "cart_1" failed: "TypeError: socket gone"'],
      ]),
    );
  });
});
