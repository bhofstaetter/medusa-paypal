import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import {
  assertOrderPayPalPaymentIsCaptured,
  deleteUnauthorizedPayPalSessionsOf,
  assertWorkflowIsNotLocked,
  findOrderIdOf,
} from '../index';

type Payment = { provider_id: string; captured_at: string | null; canceled_at: string | null };

function queryOf(rows: Record<string, unknown[]>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return {
    graph: ({ entity }: { entity: string }) => Promise.resolve({ data: rows[entity] ?? [] }),
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

const payment = (overrides: Partial<Payment>): Payment => ({
  provider_id: 'pp_paypal_paypal',
  captured_at: null,
  canceled_at: null,
  ...overrides,
});

const orderWith = (...payments: Payment[]) =>
  queryOf({ order: [{ id: 'order_1', payment_collections: [{ payments }] }] });

describe('assertOrderPayPalPaymentIsCaptured', () => {
  it('rejects an order whose PayPal payment is only authorized', async () => {
    await expect(assertOrderPayPalPaymentIsCaptured(orderWith(payment({})), 'order_1')).rejects.toThrow(
      /order_1 is only authorized; capture it first/,
    );
  });

  it('accepts an order without payments', async () => {
    await expect(assertOrderPayPalPaymentIsCaptured(orderWith(), 'order_1')).resolves.toBeUndefined();
  });

  it('accepts an unknown order', async () => {
    await expect(assertOrderPayPalPaymentIsCaptured(queryOf({}), 'order_x')).resolves.toBeUndefined();
  });

  it('accepts a payment of another provider', async () => {
    const query = orderWith(payment({ provider_id: 'pp_system_default' }));

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('accepts a captured PayPal payment', async () => {
    const query = orderWith(payment({ captured_at: '2026-01-01' }));

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('accepts a canceled PayPal payment', async () => {
    const query = orderWith(payment({ canceled_at: '2026-01-01' }));

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('rejects when any PayPal payment is still only authorized among mixed payments', async () => {
    const query = orderWith(payment({ captured_at: '2026-01-01' }), payment({}), payment({ provider_id: 'x' }));

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).rejects.toThrow(/only authorized/);
  });
});

describe('findOrderIdOf', () => {
  it('returns the id itself for an order', async () => {
    await expect(findOrderIdOf(queryOf({}), 'order', 'order_1')).resolves.toBe('order_1');
  });

  it('resolves the order of a return', async () => {
    await expect(findOrderIdOf(queryOf({ return: [{ order_id: 'order_2' }] }), 'return', 'ret_1')).resolves.toBe(
      'order_2',
    );
  });

  it('returns undefined for an unknown claim', async () => {
    await expect(findOrderIdOf(queryOf({}), 'order_claim', 'claim_1')).resolves.toBeUndefined();
  });
});

function recordingQuery(rows: Record<string, unknown[]>) {
  const requests: unknown[] = [];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  const query = {
    graph: (request: { entity: string }) => {
      requests.push(request);
      return Promise.resolve({ data: rows[request.entity] ?? [] });
    },
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
  return { query, requests };
}

describe('queries of the authorized payment lock', () => {
  it('reads the provider and the capture state of the payments of the order', async () => {
    const { query, requests } = recordingQuery({});

    await assertOrderPayPalPaymentIsCaptured(query, 'order_1');

    expect(requests).toEqual([
      {
        entity: 'order',
        fields: [
          'id',
          'payment_collections.payments.provider_id',
          'payment_collections.payments.captured_at',
          'payment_collections.payments.canceled_at',
        ],
        filters: { id: 'order_1' },
      },
    ]);
  });

  it('reads the order of an edit target by its id', async () => {
    const { query, requests } = recordingQuery({ return: [{ order_id: 'order_2' }] });

    await findOrderIdOf(query, 'return', 'ret_1');

    expect(requests).toEqual([{ entity: 'return', fields: ['order_id'], filters: { id: 'ret_1' } }]);
  });

  it('accepts collections and payments that are empty entries', async () => {
    const { query } = recordingQuery({
      order: [{ id: 'order_1', payment_collections: [null, { payments: null }, { payments: [null] }] }],
    });

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('accepts an order without payment collection list', async () => {
    const { query } = recordingQuery({ order: [{ id: 'order_1' }] });

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('rejects an authorized PayPal payment that follows empty entries', async () => {
    const { query } = recordingQuery({
      order: [{ id: 'order_1', payment_collections: [{ payments: [null, payment({})] }] }],
    });

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).rejects.toThrow(/only authorized/);
  });
});

describe('assertWorkflowIsNotLocked', () => {
  it('rejects a workflow that can change a payment collection', () => {
    expect(() => assertWorkflowIsNotLocked('confirm-order-edit-request')).toThrow(
      /can change links or the carts, payment collections and payment sessions/,
    );
  });

  it.each([
    'create-payment-link',
    'start-payment-link-pay-pal-session',
    'complete-payment-link',
    'abandon-payment-link-payment',
  ])('rejects %s: its lock is owned by the transaction id, a run by id could re-enter it', (id) => {
    expect(() => assertWorkflowIsNotLocked(id)).toThrow(/payment link/);
  });

  it('lets other workflows pass', () => {
    expect(() => assertWorkflowIsNotLocked('create-product')).not.toThrow();
  });
});

const session = (id: string, provider_id: string, status: string) => ({ id, provider_id, status });

async function deletedSessionIdsOf(paymentCollections: unknown[]): Promise<string[]> {
  const deleted: string[] = [];
  await deleteUnauthorizedPayPalSessionsOf(
    {
      query: queryOf({ order: [{ payment_collections: paymentCollections }] }),
      locking: { acquire: () => Promise.resolve(), release: () => Promise.resolve(true) },
      deleteSessions: (ids) => Promise.resolve(deleted.push(...ids)),
    },
    'order_1',
  );
  return deleted;
}

describe('deleteUnauthorizedPayPalSessionsOf selection', () => {
  it('deletes only unauthorized PayPal sessions of open collections', async () => {
    const deleted = await deletedSessionIdsOf([
      {
        id: 'paycol_1',
        status: 'not_paid',
        payment_sessions: [
          session('s1', 'pp_paypal_paypal', 'pending'),
          session('s2', 'pp_paypal_paypal', 'authorized'),
          session('s3', 'pp_system_default', 'pending'),
        ],
      },
      { id: 'paycol_2', status: 'completed', payment_sessions: [session('s4', 'pp_paypal_paypal', 'pending')] },
    ]);

    expect(deleted).toEqual(['s1']);
  });

  it('deletes the pending PayPal session of a collection awaiting payment', async () => {
    const deleted = await deletedSessionIdsOf([
      { id: 'paycol_1', status: 'awaiting', payment_sessions: [session('s1', 'pp_paypal_paypal', 'pending')] },
    ]);

    expect(deleted).toEqual(['s1']);
  });

  it('keeps a captured PayPal session', async () => {
    const deleted = await deletedSessionIdsOf([
      { id: 'paycol_1', status: 'not_paid', payment_sessions: [session('s1', 'pp_paypal_paypal', 'captured')] },
    ]);

    expect(deleted).toEqual([]);
  });
});

const collection = (id: string, sessionStatus: string) => ({
  id,
  status: 'not_paid',
  payment_sessions: [session(`s_${id}`, 'pp_paypal_paypal', sessionStatus)],
});

describe('deleteUnauthorizedPayPalSessionsOf', () => {
  it('asks for the lock key of an empty collection id when the collection has none', async () => {
    const filters: unknown[] = [];
    const rows = { order: [{ payment_collections: [{ status: 'not_paid', payment_sessions: [] }] }] };
    const query = queryOf(rows);
    const graph = query.graph.bind(query);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub fills only graph
    const recording = {
      graph: async (args: Parameters<typeof graph>[0]) => {
        filters.push([args.entity, 'filters' in args ? args.filters : undefined]);
        return graph(args);
      },
    } as unknown as typeof query;

    await deleteUnauthorizedPayPalSessionsOf(
      {
        query: recording,
        locking: { acquire: () => Promise.resolve(), release: () => Promise.resolve(true) },
        deleteSessions: () => Promise.resolve(),
      },
      'order_1',
    );

    expect(filters).toContainEqual(['payment_collection', { id: '' }]);
  });

  it('reads the sessions only after the collection lock is held and skips one authorized meanwhile', async () => {
    const order = { payment_collections: [collection('paycol_1', 'pending')] };
    const rows = { order: [order] };
    const events: string[] = [];
    const deleteSessions = vi.fn<(ids: string[]) => Promise<unknown>>((ids) =>
      Promise.resolve(events.push(`delete:${ids.join()}`)),
    );
    const locking = {
      acquire: vi.fn<(keys: string | string[]) => Promise<void>>(() => {
        order.payment_collections = [collection('paycol_1', 'authorized')];
        events.push('locked');
        return Promise.resolve();
      }),
      release: () => Promise.resolve(true),
    };

    await deleteUnauthorizedPayPalSessionsOf({ query: queryOf(rows), locking, deleteSessions }, 'order_1');

    expect(locking.acquire.mock.calls[0]?.[0]).toEqual(['paypal:payment-collection:paycol_1']);
    expect(events).toEqual(['locked']);
  });

  it('takes no lock and deletes nothing for an order without open collection', async () => {
    const locking = {
      acquire: vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve()),
      release: () => Promise.resolve(true),
    };
    const deleteSessions = vi.fn<(ids: string[]) => Promise<unknown>>(() => Promise.resolve([]));

    await deleteUnauthorizedPayPalSessionsOf(
      { query: queryOf({ order: [{ payment_collections: [] }] }), locking, deleteSessions },
      'order_1',
    );

    expect([locking.acquire.mock.calls.length, deleteSessions.mock.calls.length]).toEqual([0, 0]);
  });

  it('locks an open collection with cart under the cart id, the key of the completion lock', async () => {
    const rows = {
      order: [{ payment_collections: [collection('paycol_1', 'pending')] }],
      payment_collection: [{ cart: { id: 'cart_1' } }],
    };
    const locking = {
      acquire: vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve()),
      release: () => Promise.resolve(true),
    };

    await deleteUnauthorizedPayPalSessionsOf(
      { query: queryOf(rows), locking, deleteSessions: () => Promise.resolve([]) },
      'order_1',
    );

    expect(locking.acquire.mock.calls[0]?.[0]).toEqual(['cart_1']);
  });

  it('deletes the unauthorized sessions inside the lock', async () => {
    const query = queryOf({ order: [{ payment_collections: [collection('paycol_1', 'pending')] }] });
    const events: string[] = [];
    const locking = {
      acquire: () => Promise.resolve(void events.push('lock')),
      release: () => Promise.resolve(!!events.push('unlock')),
    };

    await deleteUnauthorizedPayPalSessionsOf(
      { query, locking, deleteSessions: (ids) => Promise.resolve(events.push(`delete:${ids.join()}`)) },
      'order_1',
    );

    expect(events).toEqual(['lock', 'delete:s_paycol_1', 'unlock']);
  });
});
