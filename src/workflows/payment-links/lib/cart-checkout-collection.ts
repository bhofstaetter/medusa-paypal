import type { PaymentCollectionDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import type { Nullish } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { Metadata } from './query-schemas';
import { isPaymentLinkCollection } from './token';

const CollectionOfCart = z.object({ cart: z.unknown().optional(), metadata: Metadata }).optional() satisfies z.ZodType<
  Nullish<Pick<PaymentCollectionDTO, 'metadata'>> | undefined
>;

// A new store session replaces the sessions of the collection, so nobody may touch a link collection;
// other providers may still pay order collections without link, as in plain Medusa
export async function assertStoreSessionIsAllowed(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentCollectionId: string,
  providerId: string,
): Promise<void> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id', 'metadata'],
    filters: { id: paymentCollectionId },
  });
  const collection = CollectionOfCart.parse(data[0]);
  if (!collection) {
    return;
  }
  if (isPaymentLinkCollection(collection.metadata)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'This payment collection belongs to a payment link; sessions are only created through the payment link',
    );
  }
  if (!collection.cart && providerId === PAYPAL_PROVIDER_ID) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal pays the collection of an order only through a payment link; create the link in the admin instead',
    );
  }
}
