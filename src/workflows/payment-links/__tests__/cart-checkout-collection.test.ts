import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { describe, expect, it } from 'vitest';

import { assertStoreSessionIsAllowed } from '../lib/cart-checkout-collection';

function queryOf(collections: Record<string, unknown>[]) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
  return { graph: () => Promise.resolve({ data: collections }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

const PAYPAL = 'pp_paypal_paypal';
const OTHER = 'pp_stripe_stripe';
const LINK_REFUSAL =
  'This payment collection belongs to a payment link; sessions are only created through the payment link';
const ORDER_REFUSAL =
  'PayPal pays the collection of an order only through a payment link; create the link in the admin instead';

describe('assertStoreSessionIsAllowed', () => {
  it.each([PAYPAL, OTHER])('accepts a %s session for the collection of a cart', async (providerId) => {
    await expect(
      assertStoreSessionIsAllowed(queryOf([{ cart: { id: 'cart_1' } }]), 'pay_col_1', providerId),
    ).resolves.toBeUndefined();
  });

  it('rejects a PayPal session for an order collection without link, which only the payment link may pay', async () => {
    await expect(assertStoreSessionIsAllowed(queryOf([{ cart: null }]), 'pay_col_1', PAYPAL)).rejects.toThrow(
      ORDER_REFUSAL,
    );
  });

  it('accepts a session of another provider for an order collection without link, as plain Medusa does', async () => {
    await expect(
      assertStoreSessionIsAllowed(queryOf([{ cart: null, metadata: null }]), 'pay_col_1', OTHER),
    ).resolves.toBeUndefined();
  });

  it.each([PAYPAL, OTHER])(
    'rejects a %s session for a payment link collection, which would replace the link session',
    async (providerId) => {
      const query = queryOf([{ cart: null, metadata: { payment_link_token: 'abc' } }]);

      await expect(assertStoreSessionIsAllowed(query, 'pay_col_1', providerId)).rejects.toThrow(LINK_REFUSAL);
    },
  );

  it.each([PAYPAL, OTHER])(
    'rejects a %s session for a collection of a cart that is marked as payment link',
    async (providerId) => {
      const query = queryOf([{ cart: { id: 'cart_1' }, metadata: { payment_link_token: 'abc' } }]);

      await expect(assertStoreSessionIsAllowed(query, 'pay_col_1', providerId)).rejects.toThrow(LINK_REFUSAL);
    },
  );

  it('leaves an unknown collection to the route', async () => {
    await expect(assertStoreSessionIsAllowed(queryOf([]), 'pay_col_1', PAYPAL)).resolves.toBeUndefined();
  });
});
