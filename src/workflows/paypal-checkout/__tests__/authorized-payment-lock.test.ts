import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import {
  assertOrderPayPalPaymentIsCaptured,
  deleteUnauthorizedPayPalSessionsOf,
  assertWorkflowIsNotLocked,
  findOrderIdOf,
} from '../index';
import { recordedLocking } from './recorded-locking';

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
});

describe('assertOrderPayPalPaymentIsCaptured with empty entries', () => {
  it('accepts collections and payments that are empty entries', async () => {
    const query = queryOf({
      order: [{ id: 'order_1', payment_collections: [null, { payments: null }, { payments: [null] }] }],
    });

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('accepts an order without payment collection list', async () => {
    const query = queryOf({ order: [{ id: 'order_1' }] });

    await expect(assertOrderPayPalPaymentIsCaptured(query, 'order_1')).resolves.toBeUndefined();
  });

  it('rejects an authorized PayPal payment that follows empty entries', async () => {
    const query = queryOf({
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
      locking: recordedLocking().locking,
      deleteSessions: (ids) => Promise.resolve(deleted.push(...ids)),
    },
    'order_1',
  );
  return deleted;
}

describe('deleteUnauthorizedPayPalSessionsOf selection', () => {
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
        locking: recordedLocking().locking,
        deleteSessions: () => Promise.resolve(),
      },
      'order_1',
    );

    expect(filters).toContainEqual(['payment_collection', { id: '' }]);
  });

  it('reads the sessions only after the collection lock is held and skips one authorized meanwhile', async () => {
    const { locking, acquiredKeys, isHeld } = recordedLocking();
    const events: string[] = [];
    const deleteSessions = vi.fn<(ids: string[]) => Promise<unknown>>((ids) =>
      Promise.resolve(events.push(`delete:${ids.join()}`)),
    );
    const graph: RemoteQueryFunction['graph'] = async (queryOptions, options) => {
      const locked = await isHeld('paypal:payment-collection:paycol_1');
      if (locked) {
        events.push('locked');
      }
      const order = { payment_collections: [collection('paycol_1', locked ? 'authorized' : 'pending')] };
      return queryOf({ order: [order] }).graph(queryOptions, options);
    };

    await deleteUnauthorizedPayPalSessionsOf({ query: { graph }, locking, deleteSessions }, 'order_1');

    expect(acquiredKeys()).toEqual([['paypal:payment-collection:paycol_1']]);
    expect(events).toEqual(['locked']);
  });

  it('takes no lock and deletes nothing for an order without open collection', async () => {
    const { locking, acquiredKeys } = recordedLocking();
    const deleteSessions = vi.fn<(ids: string[]) => Promise<unknown>>(() => Promise.resolve([]));

    await deleteUnauthorizedPayPalSessionsOf(
      { query: queryOf({ order: [{ payment_collections: [] }] }), locking, deleteSessions },
      'order_1',
    );

    expect([acquiredKeys().length, deleteSessions.mock.calls.length]).toEqual([0, 0]);
  });

  it('locks an open collection with cart under the cart id, the key of the completion lock', async () => {
    const rows = {
      order: [{ payment_collections: [collection('paycol_1', 'pending')] }],
      payment_collection: [{ cart: { id: 'cart_1' } }],
    };
    const { locking, acquiredKeys } = recordedLocking();

    await deleteUnauthorizedPayPalSessionsOf(
      { query: queryOf(rows), locking, deleteSessions: () => Promise.resolve([]) },
      'order_1',
    );

    expect(acquiredKeys()).toEqual([['cart_1']]);
  });

  it('deletes the unauthorized sessions inside the lock', async () => {
    const query = queryOf({ order: [{ payment_collections: [collection('paycol_1', 'pending')] }] });
    const { locking, acquiredKeys, releasedKeys, isHeld } = recordedLocking();
    const key = 'paypal:payment-collection:paycol_1';
    const deletions: unknown[] = [];

    await deleteUnauthorizedPayPalSessionsOf(
      { query, locking, deleteSessions: async (ids) => deletions.push({ ids, locked: await isHeld(key) }) },
      'order_1',
    );

    expect({
      acquired: acquiredKeys(),
      deletions,
      released: releasedKeys(),
      heldAfter: await isHeld(key),
    }).toEqual({
      acquired: [[key]],
      deletions: [{ ids: ['s_paycol_1'], locked: true }],
      released: [[key]],
      heldAfter: false,
    });
  });
});
