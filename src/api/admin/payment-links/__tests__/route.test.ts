import type { PaymentSessionDTO } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../../../providers/paypal/_testing';
import { containerOf } from '../../../../workflows/payment-links/_testing';
import {
  ORDER_PATH,
  eventBusOf,
  inMemoryLocking,
  voidedAtPayPal,
} from '../../../../workflows/paypal-reconciliation/_testing';
import { shopOf } from '../../../__tests__/guarded-request';
import { GET, POST } from '../route';

type Session = Pick<PaymentSessionDTO, 'id' | 'provider_id' | 'status' | 'amount' | 'currency_code'>;

const linkCollection = (sessions: Session[]) => ({
  id: 'paycol_1',
  status: 'not_paid',
  amount: 40,
  currency_code: 'eur',
  metadata: null,
  payment_sessions: sessions,
});

function call(collections: ReturnType<typeof linkCollection>[]) {
  const query = {
    graph: ({ entity }: { entity: string }) => {
      const data = entity === 'order' ? [{ id: 'order_1', payment_collections: collections }] : [{ cart: null }];
      return Promise.resolve({ data });
    },
  };
  const registrations: Record<string, unknown> = {
    [ContainerRegistrationKeys.QUERY]: query,
    [ContainerRegistrationKeys.LOGGER]: { info: () => {}, warn: () => {}, error: () => {} },
    [Modules.PAYMENT]: {},
    [Modules.LOCKING]: inMemoryLocking(),
    [Modules.EVENT_BUS]: eventBusOf([], undefined),
  };
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { body: { order_id: 'order_1' }, scope: containerOf(registrations) };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, json, status };
}

const refusal =
  'The open payment already has a payment session of pp_stripe_stripe (status authorized) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.';

beforeEach(() => {
  vi.stubEnv('STOREFRONT_URL', 'https://shop.example');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('POST /admin/payment-links', () => {
  it('answers a refusal with 409 and its own text instead of Medusa’s generic conflict message', async () => {
    const stripe: Session = {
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

  it('rethrows other errors to Medusa', async () => {
    const { result, json } = call([]);

    await expect(result).rejects.toThrow('Order order_1 has no open payment collection');
    expect(json.mock.calls).toEqual([]);
  });

  it('stores a new token at the open collection, announces the link and answers with its URL in the storefront', async () => {
    const collection = { ...linkCollection([]), payment_sessions: [], metadata: {} };
    const updatePaymentCollections = (id: string, { metadata }: Pick<typeof collection, 'metadata'>) =>
      Promise.resolve(id === collection.id && Object.assign(collection, { metadata }));
    const { container, events } = shopOf(
      { order: [{ id: 'order_1', payment_collections: [collection] }], payment_collection: [collection] },
      { updatePaymentCollections },
    );
    const json = vi.fn<(body: object) => void>();

    await Reflect.apply(POST, undefined, [{ body: { order_id: 'order_1' }, scope: container }, { json }]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    const token: unknown = Reflect.get(collection.metadata, 'payment_link_token');
    expect(token).toMatch(/^[\w-]{43}$/);
    expect({ body: json.mock.calls, events }).toEqual({
      body: [
        [
          {
            payment_link: {
              payment_collection_id: 'paycol_1',
              amount: 40,
              currency_code: 'eur',
              url: `https://shop.example/pay/paycol_1#token=${String(token)}`,
            },
          },
        ],
      ],
      events: [{ name: 'payment_link.created', data: { order_id: 'order_1', payment_collection_id: 'paycol_1' } }],
    });
  });
});

describe('GET /admin/payment-links', () => {
  const stuckCollection = {
    ...linkCollection([]),
    payment_sessions: [],
    status: 'authorized',
    metadata: { payment_link_token: 'tok' },
    cart: null,
    payments: [{ id: 'pay_1', provider_id: 'pp_paypal_paypal', data: { paypal_order_id: 'ORDER1' } }],
    order: { id: 'order_1', canceled_at: null },
  };

  async function stuckPaymentOf(order_id: string) {
    mockPayPal({ [ORDER_PATH]: voidedAtPayPal });
    const { container } = shopOf({
      order: [
        { id: 'order_1', payment_collections: [stuckCollection], summary: { pending_difference: 0 } },
        { id: 'order_2', payment_collections: [] },
      ],
      payment_collection: [stuckCollection],
    });
    const json = vi.fn<(body: object) => void>();
    await Reflect.apply(GET, undefined, [{ query: { order_id }, scope: container }, { json }]);
    return json.mock.calls;
  }

  it('names the payment of the asked order whose authorization PayPal has lost, without its token', async () => {
    expect({ order_1: await stuckPaymentOf('order_1'), order_2: await stuckPaymentOf('order_2') }).toEqual({
      order_1: [[{ stuck_payment: { payment_collection_id: 'paycol_1', amount: 40, currency_code: 'eur' } }]],
      order_2: [[{ stuck_payment: null }]],
    });
  });
});
