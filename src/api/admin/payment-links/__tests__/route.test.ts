import type { PaymentSessionDTO } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { containerOf } from '../../../../workflows/payment-links/_testing';
import { eventBusOf, inMemoryLocking } from '../../../../workflows/paypal-reconciliation/_testing';
import { POST } from '../route';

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
});
