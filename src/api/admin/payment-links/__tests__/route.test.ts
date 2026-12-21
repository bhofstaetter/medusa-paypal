import { asValue } from '@medusajs/framework/awilix';
import { ContainerRegistrationKeys, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '../route';

type Session = { id: string; provider_id: string; status: string; amount: number; currency_code: string };

const linkCollection = (sessions: Session[]) => ({
  id: 'paycol_1',
  status: 'not_paid',
  amount: 40,
  currency_code: 'eur',
  metadata: { payment_link_token: 'tok' },
  payment_sessions: sessions,
});

function call(collections = [linkCollection([])]) {
  const queries: string[] = [];
  const events: string[] = [];
  const query = {
    graph: ({ entity }: { entity: string }) => {
      queries.push(entity);
      const data = entity === 'order' ? [{ id: 'order_1', payment_collections: collections }] : [{ cart: null }];
      return Promise.resolve({ data });
    },
  };
  const container = createMedusaContainer();
  const registrations: Record<string, unknown> = {
    [ContainerRegistrationKeys.QUERY]: query,
    [ContainerRegistrationKeys.LOGGER]: { info: () => {}, warn: () => {}, error: () => {} },
    [Modules.PAYMENT]: {},
    [Modules.LOCKING]: { acquire: () => Promise.resolve(), release: () => Promise.resolve(true) },
    [Modules.EVENT_BUS]: {
      emit: (messages: { name: string }[] | { name: string }) =>
        Promise.resolve(void events.push(...[messages].flat().map(({ name }) => name))),
      releaseGroupedEvents: async () => {},
      clearGroupedEvents: async () => {},
    },
  };
  for (const [key, value] of Object.entries(registrations)) container.register(key, asValue(value));
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { body: { order_id: 'order_1' }, scope: container };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, json, status, queries, events };
}

const refusal =
  'The open payment already has a payment session of pp_stripe_stripe (status authorized) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.';

beforeEach(() => {
  vi.stubEnv('STOREFRONT_URL', 'https://shop.example');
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
    const stripe = {
      id: 'payses_2',
      provider_id: 'pp_stripe_stripe',
      status: 'authorized',
      amount: 40,
      currency_code: 'eur',
    };
    const { result, json, status } = call([linkCollection([stripe])]);
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[409]],
      body: [[{ code: 'payment_link_conflict', type: 'conflict', message: refusal }]],
    });
  });

  it('refuses an invalid STOREFRONT_URL before the workflow stores a token', async () => {
    vi.stubEnv('STOREFRONT_URL', 'shop.example');
    const { result, queries, events } = call();

    await expect(result).rejects.toThrow('STOREFRONT_URL must be an absolute http(s) URL');
    expect({ queries, events }).toEqual({ queries: [], events: [] });
  });

  it('rethrows other errors to Medusa', async () => {
    const { result, json } = call([]);

    await expect(result).rejects.toThrow('Order order_1 has no open payment collection');
    expect(json.mock.calls).toEqual([]);
  });
});
