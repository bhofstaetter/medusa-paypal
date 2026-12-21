import type { UpdatePaymentInput, UpdatePaymentOutput } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { formatAmount } from './amount';
import { checkoutDetailsOf, orderLinesOf } from './checkout-details';
import { getOrder } from './get-order';
import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import { UpdatableOrder } from './response-schemas';
import { optionalString, requireString, sessionDataOf } from './session-data';

export async function updateOrderAmount(client: PayPalClient, input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
  const data = input.data ?? {};
  const orderId = requireString(data, 'paypal_order_id');
  const currencyCode = requireString(data, 'currency_code');
  if (input.currency_code.toUpperCase() !== currencyCode) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal order currency cannot be changed');
  }
  const value = formatAmount(input.amount, currencyCode);
  if (value === optionalString(data, 'amount')) {
    return { data: sessionDataOf(data) };
  }
  const details = checkoutDetailsOf(data);
  const lines = details && orderLinesOf(details, currencyCode, value);
  const hasItems = await orderHasItems(client, orderId);
  await client.request('update order', 'PATCH', `/v2/checkout/orders/${pathId('order', orderId)}`, {
    schema: z.unknown(),
    body: amountPatchOf(currencyCode, value, lines, hasItems),
  });
  return { data: sessionDataOf(data, { amount: value }) };
}

async function orderHasItems(client: PayPalClient, orderId: string): Promise<boolean> {
  const order = await getOrder(client, orderId, UpdatableOrder);
  return Number(order.purchase_units?.[0]?.items?.length ?? 0) > 0;
}

function amountPatchOf(currencyCode: string, value: string, lines: ReturnType<typeof orderLinesOf>, hasItems: boolean) {
  const unit = "/purchase_units/@reference_id=='default'";
  const itemsOp = lines
    ? { op: 'replace', path: `${unit}/items`, value: lines.items }
    : { op: 'remove', path: `${unit}/items` };
  const amount = { currency_code: currencyCode, value, ...(hasItems && lines && { breakdown: lines.breakdown }) };
  return [...(hasItems ? [itemsOp] : []), { op: 'replace', path: `${unit}/amount`, value: amount }];
}
