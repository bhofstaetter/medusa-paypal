import type { AuthorizePaymentOutput } from '@medusajs/framework/types';
import type { z } from '@medusajs/framework/zod';

import type { PayPalAlert } from './alerts';
import { authorizeResultOf, awaitsPayment } from './orders';
import type { PayPalApiError } from './paypal-client';
import type { RefusedOrder } from './response-schemas';
import { optionalString, requireString, sessionDataOf } from './session-data';

type Order = z.output<typeof RefusedOrder>;

function receivingLimitAlertOf(
  error: PayPalApiError,
  order: Order | undefined,
  data: Record<string, unknown>,
): PayPalAlert | undefined {
  if (!error.hasIssue('TRANSACTION_RECEIVING_LIMIT_EXCEEDED')) {
    return undefined;
  }
  const sessionId = requireString(data, 'session_id');
  const orderId = optionalString(data, 'paypal_order_id');
  return {
    kind: 'receiving-limit-exceeded',
    reference: sessionId,
    ids: { session_id: sessionId, paypal_order_id: orderId, debug_id: error.debugId },
    amount: order?.purchase_units?.[0]?.amount ?? {
      currency_code: optionalString(data, 'currency_code'),
      value: optionalString(data, 'amount'),
    },
  };
}

function authorizeResultAfterRefusal(
  order: Order | undefined,
  data: Record<string, unknown>,
): AuthorizePaymentOutput | undefined {
  if (!order) {
    return undefined;
  }
  const shown = authorizeResultOf(order, data);
  if (shown) {
    return shown;
  }
  return awaitsPayment(order) ? { status: 'error', data: sessionDataOf(data, { status: 'DECLINED' }) } : undefined;
}

async function orderOrUndefined(readOrder: () => Promise<Order>): Promise<Order | undefined> {
  try {
    return await readOrder();
  } catch {
    return undefined;
  }
}

export type Gateway = { readOrder: () => Promise<Order>; emit: (alert: PayPalAlert) => Promise<void> };

export async function resultAfterRefusal(
  error: PayPalApiError,
  data: Record<string, unknown>,
  { readOrder, emit }: Gateway,
): Promise<AuthorizePaymentOutput> {
  const order = await orderOrUndefined(readOrder);
  const alert = receivingLimitAlertOf(error, order, data);
  if (alert) {
    await emit(alert);
  }
  const result = authorizeResultAfterRefusal(order, data);
  if (!result) {
    throw error;
  }
  return result;
}
