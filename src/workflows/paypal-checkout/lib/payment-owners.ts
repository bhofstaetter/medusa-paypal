import type { CartDTO, PaymentDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import type { Nullish } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const PaymentProviderRow = z.object({ provider_id: z.string().nullish() }) satisfies z.ZodType<
  Nullish<Pick<PaymentDTO, 'provider_id'>>
>;
const CollectionCartRow = z.object({
  cart: (z.object({ id: z.string().nullish() }) satisfies z.ZodType<Nullish<Pick<CartDTO, 'id'>>>).nullish(),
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
  return CollectionCartRow.optional().parse(data[0])?.cart?.id ?? undefined;
}

export async function paymentWithFields(query: Query, paymentId: string, fields: string[]): Promise<unknown> {
  const { data } = await query.graph({ entity: 'payment', fields, filters: { id: paymentId } });
  return data[0];
}
