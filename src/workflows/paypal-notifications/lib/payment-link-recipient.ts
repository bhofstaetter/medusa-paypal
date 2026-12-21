import type { OrderDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import type { Nullish } from '../../../shared/queried-money';

const Recipient = z.object({ email: z.string().nullish() }).optional() satisfies z.ZodType<
  Nullish<Pick<OrderDTO, 'email'>> | undefined
>;
const OrderOfLink = z.object({
  display_id: z.union([z.number(), z.string()]).nullable(),
  email: z.string(),
  currency_code: z.string(),
  locale: z.string().nullish(),
}) satisfies z.ZodType<
  { display_id: OrderDTO['display_id'] | string | null } & Required<Pick<OrderDTO, 'email' | 'currency_code'>> &
    Nullish<Pick<OrderDTO, 'locale'>>
>;

export async function findPaymentLinkRecipientByOrderId(
  query: Pick<RemoteQueryFunction, 'graph'>,
  orderId: string,
): Promise<z.infer<typeof OrderOfLink> | undefined> {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['display_id', 'email', 'currency_code', 'locale'],
    filters: { id: orderId },
  });
  const row: unknown = data[0];
  return Recipient.parse(row)?.email ? OrderOfLink.parse(row) : undefined;
}
