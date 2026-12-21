import type { OrderLineItemDTO } from '@medusajs/framework/types';
import { BigNumber } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow } from '../../../shared/queried-money';

export const OrderItemRow = z
  .object({
    id: z.string(),
    title: z.string().nullish(),
    quantity: QueriedMoney.nullish(),
    total: QueriedMoney.nullish(),
  })
  .nullable() satisfies z.ZodType<
  | (QueriedRow<Pick<OrderLineItemDTO, 'id'>> &
      Nullish<QueriedRow<Pick<OrderLineItemDTO, 'title' | 'quantity' | 'total'>>>)
  | null
>;

export function paymentLinkItemsOf(
  items: z.infer<typeof OrderItemRow>[],
): { id: string; title: string; quantity: number; total: number }[] {
  return items.flatMap((item) =>
    item
      ? [
          {
            id: item.id,
            title: item.title ?? '',
            quantity: new BigNumber(item.quantity ?? 0).numeric,
            total: new BigNumber(item.total ?? 0).numeric,
          },
        ]
      : [],
  );
}
