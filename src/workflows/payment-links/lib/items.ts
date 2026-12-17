import type { BigNumberInput } from '@medusajs/framework/types';
import { BigNumber } from '@medusajs/framework/utils';

type OrderItem = {
  id: string;
  title?: string | null;
  quantity?: number | null;
  total?: BigNumberInput | null;
} | null;

export function paymentLinkItemsOf(
  items: OrderItem[],
): { id: string; title: string; quantity: number; total: number }[] {
  return items.flatMap((item) =>
    item
      ? [
          {
            id: item.id,
            title: item.title ?? '',
            quantity: item.quantity ?? 0,
            total: new BigNumber(item.total ?? 0).numeric,
          },
        ]
      : [],
  );
}
