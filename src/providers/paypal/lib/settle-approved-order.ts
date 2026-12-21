import type { AuthorizePaymentOutput } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import type { PayPalAlert } from './alerts';
import { getOrder } from './get-order';
import { authorizeResultOf } from './orders';
import { PayPalApiError, pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import { resultAfterRefusal } from './refusal';
import { RefusedOrder, SettledOrder } from './response-schemas';

export async function settleApprovedOrder(
  {
    moneyClient,
    client,
    emit,
  }: { moneyClient: PayPalClient; client: PayPalClient; emit: (alert: PayPalAlert) => Promise<void> },
  data: Record<string, unknown>,
  { orderId, sessionId, capturing }: { orderId: string; sessionId: string; capturing: boolean },
): Promise<AuthorizePaymentOutput> {
  try {
    const result = await moneyClient.request(
      'authorize order',
      'POST',
      `/v2/checkout/orders/${pathId('order', orderId)}/${capturing ? 'capture' : 'authorize'}`,
      {
        schema: SettledOrder,
        requestId: `${sessionId}-${capturing ? 'capture-order' : 'authorize'}`,
        representation: true,
      },
    );
    const resultSettled = authorizeResultOf(result, data);
    if (!resultSettled) {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `PayPal order ${orderId} returned no payment`);
    }
    return resultSettled;
  } catch (error) {
    if (!(error instanceof PayPalApiError) || error.httpStatus !== 422) {
      throw error;
    }
    return resultAfterRefusal(error, data, {
      readOrder: () => getOrder(client, orderId, RefusedOrder),
      emit,
    });
  }
}
