import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it, vi } from 'vitest';

import { withCompletionOfCollectionLocked } from '../index';
import { recordedLocking } from './recorded-locking';

function queryOf(collection: object | undefined) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: () => Promise.resolve({ data: collection ? [collection] : [] }) } as unknown as Pick<
    RemoteQueryFunction,
    'graph'
  >;
}

async function lockStatesOfChange(collection: object | undefined, key: string) {
  const { locking, acquiredKeys, isHeld } = recordedLocking();
  const heldDuringChange: boolean[] = [];
  await withCompletionOfCollectionLocked({ query: queryOf(collection), locking }, 'paycol_1', async () => {
    heldDuringChange.push(await isHeld(key));
  });
  return { locked: acquiredKeys(), heldDuringChange, heldAfter: await isHeld(key) };
}

describe('withCompletionOfCollectionLocked', () => {
  it('runs the change under the cart lock of the cart completion', async () => {
    expect(await lockStatesOfChange({ cart: { id: 'cart_1' } }, 'cart_1')).toEqual({
      locked: ['cart_1'],
      heldDuringChange: [true],
      heldAfter: false,
    });
  });

  it.each([
    ['a collection without cart', {}],
    ['an unknown collection', undefined],
  ])('runs the change of %s under the payment link lock of the collection', async (_name, collection) => {
    const key = 'paypal:payment-collection:paycol_1';

    expect(await lockStatesOfChange(collection, key)).toEqual({
      locked: [key],
      heldDuringChange: [true],
      heldAfter: false,
    });
  });
});

const busy = () => new Error('busy');

describe('withCompletionOfCollectionLocked while the lock is taken', () => {
  it('gives up after 30 seconds with the error of the caller and logs it', async () => {
    const warn = vi.fn<(message: string) => void>();
    const { locking, realLocking } = recordedLocking();
    await realLocking.acquire('cart_1', { ownerId: 'cart-completion' });
    vi.useFakeTimers();
    const change = vi.fn<() => Promise<void>>(() => Promise.resolve());
    const run = withCompletionOfCollectionLocked(
      { query: queryOf({ cart: { id: 'cart_1' } }), locking, busy, logger: { warn } },
      'paycol_1',
      change,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();

    const refusal: unknown = locking.acquire.mock.settledResults.at(-1)?.value;
    expect(refusal).toEqual(new Error('Failed to acquire lock for key "cart_1"'));
    expect(await run).toMatchObject({ message: 'busy', cause: refusal });
    expect([change.mock.calls, warn.mock.calls]).toEqual([
      [],
      [['[paypal] lock of cart_1 not acquired: Error: Failed to acquire lock for key "cart_1"']],
    ]);
  });
});
