import type { UpdatePaymentInput, UpdatePaymentOutput } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { formatAmount } from './amount';
import { checkoutDetailsOf, orderLinesOf } from './checkout-details';
import { getOrder } from './get-order';
import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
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
  const hasItems = ((await getOrder(client, orderId)).purchase_units?.[0]?.items?.length ?? 0) > 0;
  // PayPal refuses a new amount that its items do not add up to (ITEM_TOTAL_REQUIRED) and replace/remove on absent items
  const unit = "/purchase_units/@reference_id=='default'";
  const itemsOp = lines
    ? { op: 'replace', path: `${unit}/items`, value: lines.items }
    : { op: 'remove', path: `${unit}/items` };
  const amount = { currency_code: currencyCode, value, ...(hasItems && lines && { breakdown: lines.breakdown }) };
  await client.request('update order', 'PATCH', `/v2/checkout/orders/${pathId('order', orderId)}`, {
    body: [...(hasItems ? [itemsOp] : []), { op: 'replace', path: `${unit}/amount`, value: amount }],
  });
  return { data: sessionDataOf(data, { amount: value }) };
}
