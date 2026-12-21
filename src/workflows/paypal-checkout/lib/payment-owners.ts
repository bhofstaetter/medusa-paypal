import type { CartDTO, PaymentDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const PaymentProviderRow = z.object({ provider_id: z.string() }) satisfies z.ZodType<Pick<PaymentDTO, 'provider_id'>>;
const CollectionCartRow = z.object({
  cart: (z.object({ id: z.string() }) satisfies z.ZodType<Pick<CartDTO, 'id'>>).nullish(),
});

export async function isPayPalPayment(query: Query, paymentId: string): Promise<boolean> {
  const { data } = await query.graph({ entity: 'payment', fields: ['provider_id'], filters: { id: paymentId } });
  return PaymentProviderRow.optional().parse(data[0])?.provider_id === PAYPAL_PROVIDER_ID;
}

export async function cartIdOfPaymentCollection(
  query: Query,
  paymentCollectionId: string,
): Promise<string | undefined> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.id'],
    filters: { id: paymentCollectionId },
  });
  return CollectionCartRow.optional().parse(data[0])?.cart?.id;
}
