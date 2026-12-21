import { asValue } from '@medusajs/framework/awilix';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../../../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../../../../../workflows/paypal-checkout/_testing';
import { ORDER_PATH, voidedAtPayPal } from '../../../../../../workflows/paypal-reconciliation/_testing';
import { POST } from '../route';

const stuckLinkCollection = {
  id: 'paycol_1',
  status: 'authorized',
  amount: 40,
  currency_code: 'eur',
  metadata: { payment_link_token: 'tok' },
  cart: null,
  payments: [{ id: 'pay_1', provider_id: 'pp_paypal_paypal', data: { paypal_order_id: 'ORDER1' } }],
  order: { id: 'order_1', canceled_at: null },
};

const lockedUntilTimeout = {
  acquire: () => {
    vi.setSystemTime(Date.now() + 10_000);
    return Promise.reject(new MedusaError(MedusaError.Types.CONFLICT, 'Failed to acquire lock'));
  },
  release: () => Promise.resolve(true),
};

function call(collection: object = stuckLinkCollection, locking: object = lockedUntilTimeout) {
  const info: string[] = [];
  const changes: unknown[][] = [];
  const query = {
    graph: ({ entity }: { entity: string }) =>
      Promise.resolve({
        data: entity === 'order' ? [{ id: 'order_1', summary: { pending_difference: 0 } }] : [collection],
      }),
  };
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: query,
    [ContainerRegistrationKeys.LOGGER]: {
      info: (message: string) => info.push(message),
      warn: () => {},
      error: () => {},
    },
    [Modules.LOCKING]: locking,
    [Modules.PAYMENT]: {
      cancelPayment: (id: string) => Promise.resolve(void changes.push(['cancel payment', id])),
      updatePaymentCollections: (id: string, data: object) =>
        Promise.resolve(void changes.push(['update collection', id, data])),
    },
  };
  const container = createMedusaContainer();
  for (const [key, value] of Object.entries(registrations)) container.register(key, asValue(value));
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { params: { id: 'paycol_1' }, scope: container };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, info, json, status, changes };
}

const free = { acquire: () => Promise.resolve(), release: () => Promise.resolve(true) };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('POST /admin/payment-links/:id/abandon', () => {
  it('runs the workflow for the collection and answers with its id', async () => {
    mockPayPal({ [ORDER_PATH]: voidedAtPayPal });
    const { result, json, status, changes } = call(stuckLinkCollection, free);
    await result;

    expect({ changes, status: status.mock.calls, body: json.mock.calls }).toEqual({
      changes: [
        ['cancel payment', 'pay_1'],
        ['update collection', 'paycol_1', { status: 'canceled' }],
      ],
      status: [],
      body: [[{ payment_collection_id: 'paycol_1' }]],
    });
  });

  it('answers a lock conflict with 409 and the admin busy message', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const { result, json, status, info } = call();
    await result;

    const message = 'The payment is being processed by another request. Please try again shortly.';
    expect({ status: status.mock.calls, body: json.mock.calls, logged: info }).toEqual({
      status: [[409]],
      body: [[{ code: 'payment_link_busy', type: 'conflict', message }]],
      logged: [message],
    });
  });

  it('answers a refusal with its own text', async () => {
    const canceled = { ...stuckLinkCollection, order: { id: 'order_1', canceled_at: '2026-01-01T00:00:00Z' } };
    const { result, json, status } = call(canceled, free);
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[409]],
      body: [
        [{ code: 'payment_link_conflict', type: 'conflict', message: 'The order is canceled. Nothing was changed.' }],
      ],
    });
  });

  it('rethrows other errors to Medusa', async () => {
    const { result, json } = call({ ...stuckLinkCollection, order: null }, free);

    await expect(result).rejects.toThrow('Payment link not found');
    expect(json.mock.calls).toEqual([]);
  });
});
