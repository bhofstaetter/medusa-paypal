import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it } from 'vitest';

import { assertCollectionIsOfCartCheckout } from '../lib/cart-checkout-collection';

function queryOf(collections: Record<string, unknown>[]) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: async () => ({ data: collections }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

describe('assertCollectionIsOfCartCheckout', () => {
  it('accepts the collection of a cart', async () => {
    await expect(
      assertCollectionIsOfCartCheckout(queryOf([{ cart: { id: 'cart_1' } }]), 'pay_col_1'),
    ).resolves.toBeUndefined();
  });

  it('rejects a collection without a cart, which is a payment link collection', async () => {
    await expect(assertCollectionIsOfCartCheckout(queryOf([{ cart: null }]), 'pay_col_1')).rejects.toThrow(
      /payment link/,
    );
  });

  it('rejects a collection of a cart that is marked as payment link', async () => {
    const query = queryOf([{ cart: { id: 'cart_1' }, metadata: { payment_link_token: 'abc' } }]);

    await expect(assertCollectionIsOfCartCheckout(query, 'pay_col_1')).rejects.toThrow(/payment link/);
  });

  it('leaves an unknown collection to the route', async () => {
    await expect(assertCollectionIsOfCartCheckout(queryOf([]), 'pay_col_1')).resolves.toBeUndefined();
  });
});
