import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { isPaymentLinkCollection } from './token';

export async function assertCollectionIsOfCartCheckout(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentCollectionId: string,
): Promise<void> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id', 'metadata'],
    filters: { id: paymentCollectionId },
  });
  const [collection] = data;
  if (collection && (!collection.cart || isPaymentLinkCollection(collection.metadata))) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'This payment collection belongs to a payment link; sessions are only created through the payment link',
    );
  }
}
