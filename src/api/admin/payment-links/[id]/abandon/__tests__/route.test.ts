import { MedusaError } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { paymentLinkRefusal } from '../../../../../../workflows/payment-links/lib/conflict';
import { POST } from '../route';

// A plain function instead of vi.fn: vitest fails the test when a vi.fn returns a rejected promise
const workflow = vi.hoisted(() => ({
  inputs: [] as object[],
  outcome: async (): Promise<void> => {},
}));

vi.mock('../../../../../../workflows/payment-links', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  abandonPaymentLinkPaymentWorkflow: () => ({
    run: async ({ input }: { input: object }) => {
      workflow.inputs.push(input);
      await workflow.outcome();
    },
  }),
}));

function call() {
  const info = vi.fn<(message: string) => void>();
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { params: { id: 'paycol_1' }, scope: { resolve: () => ({ info }) } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, info, json, status };
}

beforeEach(() => {
  workflow.inputs.length = 0;
  workflow.outcome = async () => {};
});

describe('POST /admin/payment-links/:id/abandon', () => {
  it('runs the workflow for the collection and answers with its id', async () => {
    const { result, json, status } = call();
    await result;

    expect({ inputs: workflow.inputs, status: status.mock.calls, body: json.mock.calls }).toEqual({
      inputs: [{ payment_collection_id: 'paycol_1' }],
      status: [],
      body: [[{ payment_collection_id: 'paycol_1' }]],
    });
  });

  it('answers a lock conflict with 409 and the admin busy message', async () => {
    workflow.outcome = async () => {
      throw new MedusaError(MedusaError.Types.CONFLICT, 'Failed to acquire lock for key "paycol_1"');
    };

    const { result, json, status, info } = call();
    await result;

    const message = 'The payment is being processed by another request. Please try again shortly.';
    expect({ status: status.mock.calls, body: json.mock.calls, logged: info.mock.calls }).toEqual({
      status: [[409]],
      body: [[{ code: 'payment_link_busy', type: 'conflict', message }]],
      logged: [[message]],
    });
  });

  it('answers a refusal with its own text', async () => {
    workflow.outcome = async () => {
      throw paymentLinkRefusal('The order is canceled. Nothing was changed.');
    };

    const { result, json, status } = call();
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[409]],
      body: [
        [{ code: 'payment_link_conflict', type: 'conflict', message: 'The order is canceled. Nothing was changed.' }],
      ],
    });
  });

  it('rethrows other errors to Medusa', async () => {
    workflow.outcome = async () => {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'boom');
    };

    const { result, json } = call();

    await expect(result).rejects.toThrow('boom');
    expect(json.mock.calls).toEqual([]);
  });
});
