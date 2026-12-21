import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { containerOf, projectedRow } from '../../workflows/payment-links/_testing';
import type { Row } from '../../workflows/payment-links/_testing';
import { eventBusOf, inMemoryLocking } from '../../workflows/paypal-reconciliation/_testing';

type GraphQuery = { entity: string; fields: string[]; filters: { id: string } };
const state = {
  canceled: false,
  refunds: [] as Row[],
  refundError: undefined as Error | undefined,
  queries: [] as GraphQuery[],
  events: [] as string[],
  releaseError: undefined as Error | undefined,
  acquireError: undefined as Error | undefined,
  warnings: [] as string[],
  payments: [] as Row[],
  lockedKeys: [] as (string | string[])[],
};

const paymentRowOf = (payment: Row): Row => ({
  id: 'pay_1',
  amount: 10,
  refunds: state.refunds,
  payment_collection: {
    order: { id: 'order_1', status: state.canceled ? 'canceled' : 'pending' },
  },
  ...payment,
});
const query = {
  graph: ({ entity, fields, filters }: GraphQuery) => {
    state.queries.push({ entity, fields, filters });
    const found = state.payments.map(paymentRowOf).filter(({ id }) => entity === 'payment' && id === filters.id);
    return Promise.resolve({ data: found.map((payment) => projectedRow(payment, fields)) });
  },
};
const paymentModule = {
  refundPayment: (input: Row) => {
    if (state.refundError) return Promise.reject(state.refundError);
    state.refunds.push({ id: 'ref_new', ...input });
    return Promise.resolve({ id: 'pay_1', currency_code: 'eur', refunds: [...state.refunds] });
  },
};
const orderModule = {
  listOrderTransactions: () => Promise.resolve([]),
  addOrderTransactions: (transactions: Row[]) =>
    Promise.resolve(transactions.map((transaction) => ({ id: 'ordtrx_1', ...transaction }))),
};
const eventBus = eventBusOf([], undefined);
let realLocking = inMemoryLocking();
const locking: Pick<ILockingModule, 'execute'> = {
  execute: async (keys, job, args) => {
    if (state.acquireError) throw state.acquireError;
    state.lockedKeys.push(keys);
    const jobInLock = () => {
      state.events.push('acquire');
      return job();
    };
    return realLocking.execute(keys, jobInLock, args).finally(() => {
      state.events.push('release');
      if (state.releaseError) throw state.releaseError;
    });
  },
};

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;
type Route = { matcher: string; methods?: string[]; middlewares?: Handler[] };
// the handler counts refunds in a module variable: every test gets a fresh module
let refundRoute: Route | undefined;

type Res = {
  destroyed?: boolean;
  status: (status: number) => Res;
  json: (body: unknown) => Res;
  send: (body: string) => Res;
  end: (chunk: string) => Res;
};
const answerWithJson = (res: Res) => res.status(200).json({ payment: 'from medusa' });

function expressResponseOf(sent: [number, unknown][], destroyed: boolean): Res {
  let code = 200;
  const res: Res = {
    destroyed,
    status: (status: number) => {
      code = status;
      return res;
    },
    json: (body: unknown) => res.send(JSON.stringify(body)),
    send: (body: string) => res.end(body),
    end: (chunk: string) => {
      if (sent.length > 0) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'ERR_HTTP_HEADERS_SENT');
      state.events.push(`answer ${code}`);
      sent.push([code, JSON.parse(chunk)]);
      return res;
    },
  };
  return res;
}

const medusaRouteAnsweringLater = (medusaAnswers: (res: Res) => unknown, res: Res) =>
  vi.fn<() => void>(() => {
    state.events.push('next');
    setTimeout(() => medusaAnswers(res), 5);
  });

function call(
  medusaAnswers: (res: Res) => unknown = answerWithJson,
  destroyed = false,
  params: Record<string, string> = { id: 'pay_1' },
) {
  const sent: [number, unknown][] = [];
  const res = expressResponseOf(sent, destroyed);
  const next = medusaRouteAnsweringLater(medusaAnswers, res);
  const logger = { warn: (message: string) => state.warnings.push(message), info: () => {}, error: () => {} };
  const scope = containerOf({
    locking,
    query,
    logger,
    payment: paymentModule,
    order: orderModule,
    event_bus: eventBus,
  });
  const req = {
    params,
    auth_context: { actor_id: 'user_1' },
    validatedBody: { amount: 5, note: 'n' },
    queryConfig: { fields: ['id', 'amount'] },
    scope,
  };
  const result = refundRoute?.middlewares?.[0]?.(req, res, next);
  return { result, sent, next };
}

beforeEach(async () => {
  vi.resetModules();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handlers are not exported, the config holds them untyped
  const { routes } = (await import('../middlewares.js')).default as unknown as { routes: Route[] };
  refundRoute = routes.find((route) => route.matcher === '/admin/payments/:id/refund');
  state.canceled = false;
  state.refunds = [];
  state.refundError = undefined;
  state.queries = [];
  state.events = [];
  state.releaseError = undefined;
  state.acquireError = undefined;
  state.warnings = [];
  state.payments = [{ provider_id: 'pp_paypal_paypal' }];
  state.lockedKeys = [];
  realLocking = inMemoryLocking();
});

const paymentReadOf = (id: string, ...fields: string[]): GraphQuery => ({ entity: 'payment', fields, filters: { id } });
const providerReadOf = (id: string) => paymentReadOf(id, 'provider_id');
const orderStatusReadOf = (id: string) => paymentReadOf(id, 'payment_collection.order.status');
const earlierRefundsReadOf = (id: string) =>
  paymentReadOf(
    id,
    'refunds.id',
    'refunds.idempotency_key',
    'payment_collection.order.id',
    'payment_collection.order.transactions.reference',
    'payment_collection.order.transactions.reference_id',
  );
const fieldsBesidesStackOf = ({ name, message, ...fields }: Error) => ({
  ...Object.fromEntries(Object.entries(fields).filter(([field]) => field !== 'stack')),
  name,
  message,
});

describe('POST /admin/payments/:id/refund', () => {
  it('is one middleware on the POST of the refund route', () => {
    expect([refundRoute?.methods, refundRoute?.middlewares?.length]).toEqual([['POST'], 1]);
  });

  it("hands the refund of an order that is not canceled to Medusa's route and holds the lock until it answered", async () => {
    const { result, sent } = call();
    await result;

    expect(state.queries).toEqual([providerReadOf('pay_1'), orderStatusReadOf('pay_1')]);
    expect(state.lockedKeys).toEqual(['payment-refund:pay_1']);
    expect(state.events).toEqual(['acquire', 'next', 'answer 200', 'release']);
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
    expect(state.refunds).toEqual([]);
  });

  it.each([
    ['res.send', (res: Res) => res.status(200).send(JSON.stringify({ payment: 'from medusa' }))],
    ['res.end', (res: Res) => res.status(200).end(JSON.stringify({ payment: 'from medusa' }))],
  ])("holds the lock until Medusa's route answered, also when it answers with %s", async (_name, answer) => {
    const { result, sent } = call(answer);
    await result;

    expect(state.events).toEqual(['acquire', 'next', 'answer 200', 'release']);
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
  });

  it("holds the lock until Medusa's route answered with its error, and leaves the error to Medusa", async () => {
    const { result, sent } = call((res) => res.status(400).json({ type: 'invalid_data', message: 'refused' }));
    await result;

    expect(state.events).toEqual(['acquire', 'next', 'answer 400', 'release']);
    expect(sent).toEqual([[400, { type: 'invalid_data', message: 'refused' }]]);
  });

  it('looks up and refunds the payment with an empty id when the route has no id param', async () => {
    state.payments = [{ id: '', provider_id: 'pp_paypal_paypal' }];
    state.canceled = true;
    const { result, sent, next } = call(answerWithJson, false, {});
    await result;

    expect(next).not.toHaveBeenCalled();
    expect(state.queries).toEqual([
      providerReadOf(''),
      orderStatusReadOf(''),
      earlierRefundsReadOf(''),
      paymentReadOf('', 'id', 'amount'),
    ]);
    expect(state.lockedKeys).toEqual(['payment-refund:']);
    expect(state.events).toEqual(['acquire', 'answer 200', 'release']);
    expect(state.refunds).toEqual([{ id: 'ref_new', payment_id: '', created_by: 'user_1', amount: 5, note: 'n' }]);
    expect(sent).toEqual([[200, { payment: { id: '', amount: 10 } }]]);
  });

  it('answers a refund held up by another refund with 409 as JSON that keeps its own text, which the error handler of Medusa replaces for every conflict', async () => {
    state.acquireError = new Error('taken');
    vi.useFakeTimers();
    const { result, sent, next } = call();
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();

    await expect(result).resolves.toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    expect(sent).toEqual([
      [
        409,
        {
          code: 'payment_refund_busy',
          type: 'conflict',
          message:
            'Another refund of payment pay_1 is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key',
        },
      ],
    ]);
  });

  it.each([
    ['a conflict with another code', new MedusaError(MedusaError.Types.CONFLICT, 'x', 'other')],
    ['a plain error with the busy code', Object.assign(new Error('x'), { code: 'payment_refund_busy' })],
    ['a plain error', new Error('boom')],
  ])(
    'rethrows %s of a started refund of a canceled order without answering: it does not come from the lock, and the workflow of Medusa hands it on as a plain object with the same fields',
    async (_name, error) => {
      state.canceled = true;
      state.refundError = error;
      const { result, sent } = call();

      const rejected = await result?.then(() => undefined, fieldsBesidesStackOf);
      expect(rejected).toStrictEqual(fieldsBesidesStackOf(error));
      expect(sent).toEqual([]);
      expect(state.events).toEqual(['acquire', 'release']);
    },
  );

  it('answers once and logs it when the lock cannot be released after the refund: a rejection would make the error handler of Medusa answer again', async () => {
    state.releaseError = new Error('ECONNREFUSED');
    const warning = 'could not be released';
    const { result, sent } = call();

    await expect(result).resolves.toBeUndefined();
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
    expect(state.warnings).toEqual([expect.stringContaining(warning)]);
  });

  it.each([
    ['a payment of another provider', [{ provider_id: 'pp_system_default' }]],
    ['an unknown payment', []],
  ])("leaves the refund of %s to Medusa's route without the lock", async (_name, payments) => {
    state.payments = payments;
    state.canceled = true;
    const { result, sent } = call();
    await result;
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(state.lockedKeys).toEqual([]);
    expect(state.events).toEqual(['next', 'answer 200']);
    expect(state.queries).toEqual([providerReadOf('pay_1')]);
    expect(state.refunds).toEqual([]);
  });

  it('refuses a third refund while two of other payments run, without the lock, and takes refunds again when one ended', async () => {
    state.payments.push({ id: 'pay_2', provider_id: 'pp_paypal_paypal' });
    const held: Res[] = [];
    const hold = (res: Res) => held.push(res);
    const first = call(hold);
    const second = call(hold, false, { id: 'pay_2' });
    await vi.waitFor(() => expect(held).toHaveLength(2));

    const third = call();
    await third.result;
    expect(third.next).not.toHaveBeenCalled();
    expect(third.sent).toEqual([
      [
        409,
        {
          code: 'payment_refund_busy',
          type: 'conflict',
          message:
            '2 refunds of PayPal payments are already running or waiting in this server process, this refund was not started; retry in a few seconds, with the same idempotency key if you sent one',
        },
      ],
    ]);
    expect(state.lockedKeys).toEqual(['payment-refund:pay_1', 'payment-refund:pay_2']);
    expect(state.events).toEqual(['acquire', 'acquire', 'next', 'next', 'answer 409']);

    held.forEach(answerWithJson);
    await Promise.all([first.result, second.result]);
    const fourth = call();
    await fourth.result;
    expect(fourth.sent).toEqual([[200, { payment: 'from medusa' }]]);
  });

  it('frees the place of a refund that failed', async () => {
    state.canceled = true;
    state.refundError = new Error('boom');
    await Promise.allSettled([call().result, call().result]);
    state.refundError = undefined;

    const { result, sent } = call();
    await result;
    expect(sent).toEqual([[200, { payment: { id: 'pay_1', amount: 10 } }]]);
  });

  it('starts nothing for a caller that hung up while it waited, as it never learns the outcome and may retry, and frees its place', async () => {
    const gone = call(answerWithJson, true);
    await gone.result;
    const other = call(answerWithJson, true);
    await other.result;
    expect({
      next: [gone.next.mock.calls.length, other.next.mock.calls.length],
      sent: [gone.sent, other.sent],
    }).toEqual({
      next: [0, 0],
      sent: [[], []],
    });
    expect(state.events).toEqual(['acquire', 'release', 'acquire', 'release']);

    const { result, sent } = call();
    await result;
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
  });

  it('frees the place of a refund that answered busy', async () => {
    state.acquireError = new Error('taken');
    vi.useFakeTimers();
    const first = call();
    const second = call();
    const busy = Promise.allSettled([first.result, second.result]);
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();
    await busy;
    state.acquireError = undefined;
    expect([first.sent, second.sent]).toEqual([
      [[409, expect.objectContaining({ code: 'payment_refund_busy' })]],
      [[409, expect.objectContaining({ code: 'payment_refund_busy' })]],
    ]);

    const { result, sent } = call();
    await result;
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
  });
});
