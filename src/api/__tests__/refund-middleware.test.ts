import { MedusaError } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import middlewares from '../middlewares';

const state = vi.hoisted(() => ({
  canceled: false,
  canceledChecks: [] as unknown[],
  workflowInputs: [] as unknown[],
  workflowError: undefined as unknown,
  graphCalls: [] as unknown[],
  events: [] as string[],
  released: true,
  releaseError: undefined as unknown,
  acquireError: undefined as unknown,
  warnings: [] as string[],
}));

vi.mock('../../workflows/paypal-checkout', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isOrderOfPaymentCanceled: async (query: unknown, id: string) => {
    state.canceledChecks.push([query, id]);
    return state.canceled;
  },
  refundPaymentOfCanceledOrderWorkflow: () => ({
    run: async (args: unknown) => {
      state.workflowInputs.push(args);
      if (state.workflowError) throw state.workflowError;
    },
  }),
}));

const query = {
  graph: async (args: unknown) => {
    state.graphCalls.push(args);
    return { data: [{ id: 'pay_1', amount: 10 }] };
  },
};
const locking = {
  acquire: async () => {
    if (state.acquireError) throw state.acquireError;
    state.events.push('acquire');
  },
  release: async () => {
    state.events.push('release');
    if (state.releaseError) throw state.releaseError;
    return state.released;
  },
};

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handlers are not exported, the config holds them untyped
const { routes } = middlewares as unknown as {
  routes: { matcher: string; methods?: string[]; middlewares?: Handler[] }[];
};
const refundRoute = routes.find((route) => route.matcher === '/admin/payments/:id/refund');

// next() stands for Medusa's route: it answers once, later
function call(medusaAnswers = true) {
  const sent: [number, unknown][] = [];
  let code = 200;
  const res = {
    status: (status: number) => {
      code = status;
      return res;
    },
    // as Express: a second answer throws ERR_HTTP_HEADERS_SENT
    json: (body: unknown) => {
      if (sent.length > 0) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'ERR_HTTP_HEADERS_SENT');
      state.events.push(`answer ${code}`);
      sent.push([code, body]);
      return res;
    },
  };
  const next = vi.fn<() => void>(() => {
    state.events.push('next');
    if (medusaAnswers) setTimeout(() => res.status(200).json({ payment: 'from medusa' }), 5);
  });
  const req = {
    params: { id: 'pay_1' },
    auth_context: { actor_id: 'user_1' },
    validatedBody: { amount: 5, note: 'n' },
    queryConfig: { fields: ['id', 'amount'] },
    scope: {
      resolve: (key: string) =>
        ({ locking, query, logger: { warn: (message: string) => state.warnings.push(message) } })[key],
    },
  };
  const result = refundRoute?.middlewares?.[0]?.(req, res, next);
  return { result, sent, next };
}

beforeEach(() => {
  state.canceled = false;
  state.canceledChecks = [];
  state.workflowInputs = [];
  state.workflowError = undefined;
  state.graphCalls = [];
  state.events = [];
  state.released = true;
  state.releaseError = undefined;
  state.acquireError = undefined;
  state.warnings = [];
});

describe('POST /admin/payments/:id/refund', () => {
  it('is one middleware on the POST of the refund route', () => {
    expect([refundRoute?.methods, refundRoute?.middlewares?.length]).toEqual([['POST'], 1]);
  });

  it("hands the refund of an order that is not canceled to Medusa's route and holds the lock until it answered", async () => {
    const { result, sent } = call();
    await result;

    expect(state.canceledChecks).toEqual([[query, 'pay_1']]);
    expect(state.events).toEqual(['acquire', 'next', 'answer 200', 'release']);
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
    expect(state.workflowInputs).toEqual([]);
  });

  it('refunds the payment of a canceled order with the workflow and answers 200 with the payment', async () => {
    state.canceled = true;
    const { result, sent, next } = call();
    await result;

    expect(next).not.toHaveBeenCalled();
    expect(state.workflowInputs).toEqual([
      { input: { payment_id: 'pay_1', created_by: 'user_1', amount: 5, note: 'n' } },
    ]);
    expect(state.graphCalls).toEqual([{ entity: 'payment', fields: ['id', 'amount'], filters: { id: 'pay_1' } }]);
    expect(sent).toEqual([[200, { payment: { id: 'pay_1', amount: 10 } }]]);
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
    state.workflowError = error;
    const { result, sent } = call();

    await expect(result).rejects.toBe(error);
    expect(sent).toEqual([]);
    expect(state.events).toEqual(['acquire', 'release']);
  });

  it.each([
    ['was lost before its release', undefined, 'was lost before the job ended'],
    ['cannot be released', new Error('ECONNREFUSED'), 'not released'],
  ])('answers once and logs it when the lock %s after the refund', async (_name, releaseError, warning) => {
    state.released = false;
    state.releaseError = releaseError;
    const { result, sent } = call();

    // a rejection after Medusa's answer would reach Medusa's error handler, which answers a second time
    await expect(result).resolves.toBeUndefined();
    expect(sent).toEqual([[200, { payment: 'from medusa' }]]);
    expect(state.warnings).toEqual([expect.stringContaining(warning)]);
  });
});
