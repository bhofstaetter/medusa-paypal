import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import { withCompletionOfCollectionLocked } from '../index';

function queryOf(collection: object | undefined) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: async () => ({ data: collection ? [collection] : [] }) } as unknown as Pick<
    RemoteQueryFunction,
    'graph'
  >;
}

async function lockedKeysFor(collection: object | undefined) {
  const locked: (string | string[])[] = [];
  const locking = {
    acquire: async (keys: string | string[]) => void locked.push(keys),
    release: async () => true,
  };
  let changed = false;
  await withCompletionOfCollectionLocked({ query: queryOf(collection), locking }, 'paycol_1', async () => {
    changed = true;
  });
  return { locked, changed };
}

describe('withCompletionOfCollectionLocked', () => {
  it('runs the change under the cart lock of the cart completion', async () => {
    expect(await lockedKeysFor({ cart: { id: 'cart_1' } })).toEqual({
      locked: ['cart_1'],
      changed: true,
    });
  });

  it.each([
    ['a collection without cart', {}],
    ['an unknown collection', undefined],
  ])('runs the change of %s under the payment link lock of the collection', async (_name, collection) => {
    expect(await lockedKeysFor(collection)).toEqual({ locked: ['paypal:payment-collection:paycol_1'], changed: true });
  });
});

const busy = () => new Error('busy');

describe('withCompletionOfCollectionLocked while the lock is taken', () => {
  it('gives up after 30 seconds with the error of the caller and logs it', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = { acquire: async () => Promise.reject(new Error('taken')), release: async () => true };
    vi.useFakeTimers();
    const change = vi.fn<() => Promise<void>>(async () => {});
    const run = withCompletionOfCollectionLocked(
      { query: queryOf({ cart: { id: 'cart_1' } }), locking, busy, logger: { warn } },
      'paycol_1',
      change,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();

    expect(await run).toMatchObject({ message: 'busy', cause: new Error('taken') });
    expect([change.mock.calls, warn.mock.calls]).toEqual([
      [],
      [['[paypal] lock of cart_1 not acquired: Error: taken']],
    ]);
  });
});
