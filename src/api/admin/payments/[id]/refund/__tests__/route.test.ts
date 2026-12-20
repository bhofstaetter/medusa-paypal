import { MedusaError } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '../route';

const state = vi.hoisted(() => ({
  canceled: false,
  medusaRefund: undefined as unknown[] | undefined,
  canceledChecks: [] as unknown[],
  workflowInputs: [] as unknown[],
  queryRef: { query: true },
  lock: { acquire: async (): Promise<void> => {}, release: async () => true },
  refundError: undefined as unknown,
}));

vi.mock('@medusajs/medusa/api/admin/payments/[id]/refund/route', () => ({
  POST: async (...args: unknown[]) => {
    state.medusaRefund = args;
    if (state.refundError) throw state.refundError;
    return 'medusa-result';
  },
}));
vi.mock('@medusajs/medusa/api/admin/payments/helpers', () => ({
  refetchPayment: async (id: string, _scope: unknown, fields: unknown) => ({ id, fields }),
}));
vi.mock('../../../../../../workflows/paypal-checkout', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isOrderOfPaymentCanceled: async (query: unknown, id: string) => {
    state.canceledChecks.push([query, id]);
    return state.canceled;
  },
  refundPaymentOfCanceledOrderWorkflow: () => ({
    run: async (args: unknown) => {
      state.workflowInputs.push(args);
    },
  }),
}));

function call() {
  const end = vi.fn<(body: string) => void>();
  const type = vi.fn<(t: string) => { end: typeof end }>(() => ({ end }));
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json; type: typeof type }>(() => ({ json, type }));
  const req = {
    params: { id: 'pay_1' },
    auth_context: { actor_id: 'user_1' },
    validatedBody: { amount: 5, note: 'n' },
    queryConfig: { fields: ['id', 'amount'] },
    scope: {
      resolve: (key: string) => ({ locking: state.lock, logger: { warn: () => undefined } })[key] ?? state.queryRef,
    },
  };
  const res = { status, json };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, res as never);
  return { result, req, res, json, status, type, end };
}

beforeEach(() => {
  state.canceled = false;
  state.medusaRefund = undefined;
  state.canceledChecks = [];
  state.workflowInputs = [];
  state.lock = { acquire: async () => {}, release: async () => true };
  state.refundError = undefined;
});

describe('POST /admin/payments/:id/refund', () => {
  it('hands the refund of an order that is not canceled to Medusa and returns its result', async () => {
    const { result, req, res } = call();

    await expect(result).resolves.toBe('medusa-result');
    expect(state.canceledChecks).toEqual([[state.queryRef, 'pay_1']]);
    expect(state.medusaRefund?.[0]).toBe(req);
    expect(state.medusaRefund?.[1]).toBe(res);
    expect(state.workflowInputs).toEqual([]);
  });

  it('refunds the payment of a canceled order with the workflow and answers 200 with the payment', async () => {
    state.canceled = true;
    const { result, json, status } = call();
    await result;

    expect(state.medusaRefund).toBeUndefined();
    expect(state.workflowInputs).toEqual([
      { input: { payment_id: 'pay_1', created_by: 'user_1', amount: 5, note: 'n' } },
    ]);
    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[200]],
      body: [[{ payment: { id: 'pay_1', fields: ['id', 'amount'] } }]],
    });
  });

  it('answers a refund held up by another refund with 409 as JSON that keeps its own text', async () => {
    state.lock = { acquire: () => Promise.reject(new Error('taken')), release: async () => true };
    vi.useFakeTimers();
    const { result, status, type, end, json } = call();
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();

    await expect(result).resolves.toBeUndefined();
    expect(status.mock.calls).toEqual([[409]]);
    expect(type.mock.calls).toEqual([['json']]);
    expect(json).not.toHaveBeenCalled();
    expect(JSON.parse(end.mock.calls[0]?.[0] ?? '')).toEqual({
      code: 'payment_refund_busy',
      type: 'conflict',
      message:
        'Another refund of payment pay_1 is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key',
    });
    expect(end.mock.calls).toHaveLength(1);
  });

  it.each([
    ['a conflict with another code', new MedusaError(MedusaError.Types.CONFLICT, 'x', 'other')],
    ['a plain error with the busy code', Object.assign(new Error('x'), { code: 'payment_refund_busy' })],
    ['a plain error', new Error('boom')],
  ])('rethrows %s without answering', async (_name, error) => {
    // the refund started, so the error does not come from a lock that was not acquired
    state.refundError = error;
    const { result, status } = call();

    await expect(result).rejects.toBe(error);
    expect(status).not.toHaveBeenCalled();
  });
});
