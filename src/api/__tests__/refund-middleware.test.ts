import { asValue } from '@medusajs/framework/awilix';
import { MedusaError, createMedusaContainer } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  canceled: false,
  refunds: [] as unknown[],
  refundError: undefined as Error | undefined,
  graphCalls: [] as { fields: string[] }[],
  events: [] as string[],
  releaseError: undefined as Error | undefined,
  acquireError: undefined as Error | undefined,
  warnings: [] as string[],
  payment: undefined as { provider_id: string } | undefined,
};

const CANCELED_CHECK = { entity: 'payment', fields: ['payment_collection.order.status'], filters: { id: 'pay_1' } };

const paymentRowOf = (fields: string[]) => {
  if (fields.includes('payment_collection.order.status')) {
    return { payment_collection: { order: { status: state.canceled ? 'canceled' : 'pending' } } };
  }
  if (fields.includes('refunds.id')) {
    return { refunds: [], payment_collection: { order: { id: 'order_1', transactions: [] } } };
  }
  return { id: 'pay_1', amount: 10, ...state.payment };
};
const query = {
  graph: (args: { fields: string[] }) => {
    state.graphCalls.push(args);
    return Promise.resolve({ data: state.payment ? [paymentRowOf(args.fields)] : [] });
  },
};
const paymentModule = {
  refundPayment: (input: unknown) => {
    state.refunds.push(input);
    return state.refundError
      ? Promise.reject(state.refundError)
      : Promise.resolve({ id: 'pay_1', currency_code: 'eur', refunds: [] });
  },
};
const eventBus = { emit: async () => {}, releaseGroupedEvents: async () => {}, clearGroupedEvents: async () => {} };
const locking = {
  execute: async <T>(_key: string, job: () => Promise<T>) => {
    if (state.acquireError) throw state.acquireError;
    state.events.push('acquire');
    const outcome = await job().then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    state.events.push('release');
    if (state.releaseError) throw state.releaseError;
    if ('error' in outcome) throw outcome.error;
    return outcome.result;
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

// next() stands for Medusa's route: it answers once, later
function call(
  medusaAnswers: (res: Res) => unknown = answerWithJson,
  destroyed = false,
  params: Record<string, string> = { id: 'pay_1' },
) {
  const sent: [number, unknown][] = [];
  let code = 200;
  // as Express: json calls send, send calls end, and a second answer throws ERR_HTTP_HEADERS_SENT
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
  const next = vi.fn<() => void>(() => {
    state.events.push('next');
    setTimeout(() => medusaAnswers(res), 5);
  });
  const scope = createMedusaContainer();
  const logger = { warn: (message: string) => state.warnings.push(message), info: () => {}, error: () => {} };
  for (const [key, value] of Object.entries({
    locking,
    query,
    logger,
    payment: paymentModule,
    order: {},
    event_bus: eventBus,
  })) {
    scope.register(key, asValue(value));
  }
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
  state.graphCalls = [];
  state.events = [];
  state.releaseError = undefined;
  state.acquireError = undefined;
  state.warnings = [];
  state.payment = { provider_id: 'pp_paypal_paypal' };
});

describe('POST /admin/payments/:id/refund', () => {
  it('is one middleware on the POST of the refund route', () => {
    expect([refundRoute?.methods, refundRoute?.middlewares?.length]).toEqual([['POST'], 1]);
  });

  it("hands the refund of an order that is not canceled to Medusa's route and holds the lock until it answered", async () => {
    const { result, sent } = call();
    await result;

    expect(state.graphCalls).toEqual([
      { entity: 'payment', fields: ['provider_id'], filters: { id: 'pay_1' } },
      CANCELED_CHECK,
    ]);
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

  it('looks up an empty payment id when the route has no id param, and leaves the refund to Medusa', async () => {
    state.payment = undefined;
    const { result } = call(answerWithJson, false, {});
    await result;

    expect(state.graphCalls).toEqual([{ entity: 'payment', fields: ['provider_id'], filters: { id: '' } }]);
  });

  it('refunds the payment of a canceled order with the workflow and answers 200 with the payment', async () => {
    state.canceled = true;
    const { result, sent, next } = call();
    await result;

    expect(next).not.toHaveBeenCalled();
    expect(state.refunds).toEqual([{ payment_id: 'pay_1', created_by: 'user_1', amount: 5, note: 'n' }]);
    expect(state.graphCalls).toEqual([
      { entity: 'payment', fields: ['provider_id'], filters: { id: 'pay_1' } },
      CANCELED_CHECK,
      {
        entity: 'payment',
        fields: [
          'refunds.id',
          'refunds.idempotency_key',
          'payment_collection.order.id',
          'payment_collection.order.transactions.reference',
          'payment_collection.order.transactions.reference_id',
        ],
        filters: { id: 'pay_1' },
      },
      { entity: 'payment', fields: ['id', 'amount'], filters: { id: 'pay_1' } },
    ]);
    expect(sent).toEqual([[200, { payment: { id: 'pay_1', amount: 10, provider_id: 'pp_paypal_paypal' } }]]);
    expect(state.events).toEqual(['acquire', 'answer 200', 'release']);
  });

  it('answers a refund held up by another refund with 409 as JSON that keeps its own text', async () => {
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
  ])('rethrows %s of the refund of a canceled order without answering', async (_name, error) => {
    // the refund started, so the error does not come from a lock that was not acquired
    state.canceled = true;
    state.refundError = error;
    const { result, sent } = call();

    // Medusa's workflow engine hands the error on serialized: same fields, not the same object
    await expect(result).rejects.toMatchObject({
      ...Object.fromEntries(Object.entries(error)),
      name: error.name,
      message: error.message,
    });
    expect(sent).toEqual([]);
    expect(state.events).toEqual(['acquire', 'release']);
  });

  it('answers once and logs it when the lock cannot be released after the refund', async () => {
    state.releaseError = new Error('ECONNREFUSED');
    const warning = 'could not be released';
    const { result, sent } = call();

    // a rejection after Medusa's answer would reach Medusa's error handler, which answers a second time
    await expect(result).resolves.toBeUndefined();
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
    expect(state.warnings).toEqual([expect.stringContaining(warning)]);
  });

  it.each([
    ['a payment of another provider', { provider_id: 'pp_system_default' }],
    ['an unknown payment', undefined],
  ])("leaves the refund of %s to Medusa's route without the lock", async (_name, payment) => {
    state.payment = payment;
    state.canceled = true;
    const { result, sent } = call();
    await result;
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(state.events).toEqual(['next', 'answer 200']);
    expect(state.graphCalls).toEqual([{ entity: 'payment', fields: ['provider_id'], filters: { id: 'pay_1' } }]);
    expect(state.refunds).toEqual([]);
  });

  it('refuses a third refund while two run, without the lock, and takes refunds again when one ended', async () => {
    const held: Res[] = [];
    const hold = (res: Res) => held.push(res);
    const first = call(hold);
    const second = call(hold);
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
    expect(sent).toEqual([[200, { payment: { id: 'pay_1', amount: 10, provider_id: 'pp_paypal_paypal' } }]]);
  });

  it('starts nothing for a caller that hung up while it waited, and frees its place', async () => {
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
