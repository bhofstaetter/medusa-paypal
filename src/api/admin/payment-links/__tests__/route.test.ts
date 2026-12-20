import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { paymentLinkRefusal } from '../../../../workflows/payment-links/lib/conflict';
import { POST } from '../route';

// A plain function instead of vi.fn: vitest fails the test when a vi.fn returns a rejected promise
const workflow = vi.hoisted(() => ({
  runs: 0,
  outcome: async (): Promise<object> => ({
    payment_collection_id: 'paycol_1',
    amount: 40,
    currency_code: 'eur',
    token: 'tok',
  }),
}));

vi.mock('../../../../workflows/payment-links', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createPaymentLinkWorkflow: () => ({
    run: async () => {
      workflow.runs += 1;
      return { result: await workflow.outcome() };
    },
  }),
}));

function call() {
  const info = vi.fn<(message: string) => void>();
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { body: { order_id: 'order_1' }, scope: { resolve: () => ({ info }) } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, json, status };
}

const refusal = 'The open payment already has a payment session of pp_stripe_stripe (status pending) …';
const linkIssued = workflow.outcome;

beforeEach(() => {
  vi.stubEnv('STOREFRONT_URL', 'https://shop.example');
  workflow.outcome = linkIssued;
  workflow.runs = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /admin/payment-links', () => {
  it('answers with the link URL', async () => {
    const { result, json, status } = call();
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [],
      body: [
        [
          {
            payment_link: {
              payment_collection_id: 'paycol_1',
              amount: 40,
              currency_code: 'eur',
              url: 'https://shop.example/pay/paycol_1#token=tok',
            },
          },
        ],
      ],
    });
  });

  it('answers a refusal with 409 and its own text instead of Medusa’s generic conflict message', async () => {
    workflow.outcome = async () => {
      throw paymentLinkRefusal(refusal);
    };

    const { result, json, status } = call();
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[409]],
      body: [[{ code: 'payment_link_conflict', type: 'conflict', message: refusal }]],
    });
  });

  it('refuses an invalid STOREFRONT_URL before the workflow stores a token', async () => {
    vi.stubEnv('STOREFRONT_URL', 'shop.example');

    await expect(call().result).rejects.toThrow('STOREFRONT_URL must be an absolute http(s) URL');
    expect(workflow.runs).toBe(0);
  });

  it('rethrows other errors to Medusa', async () => {
    workflow.outcome = async () => {
      throw new MedusaError(MedusaError.Types.NOT_FOUND, 'Order order_1 has no open payment collection');
    };

    const { result, json } = call();

    await expect(result).rejects.toThrow('Order order_1 has no open payment collection');
    expect(json.mock.calls).toEqual([]);
  });
});
