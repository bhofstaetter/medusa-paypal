import type { Logger } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { errorMessageOf } from './error-message';
import { getOrder } from './get-order';
import { authorizationOf, capturableAuthorizationOf, firstCaptureOf, heldPaymentOf } from './orders';
import { isUnknownToPayPal } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import { ReleasableOrder } from './response-schemas';
import { optionalString, requireString } from './session-data';
import { voidAuthorization } from './void-authorization';

function alertDelete(logger: Logger, fields: Record<string, unknown>): void {
  logger.error(`[paypal] ALERT delete ${JSON.stringify(fields)}`);
}

export async function releaseAuthorization(
  { client, logger }: { client: PayPalClient; logger: Logger },
  data: Record<string, unknown>,
  orderId: string,
): Promise<void> {
  const session_id = optionalString(data, 'session_id');
  const failed = (error: unknown) => {
    alertDelete(logger, {
      session_id,
      paypal_order_id: orderId,
      error: errorMessageOf(error),
    });
  };
  const order = await getOrder(client, orderId, ReleasableOrder).catch((error: unknown) => {
    if (isUnknownToPayPal(error)) {
      return undefined;
    }
    throw error;
  });
  if (!order) {
    return;
  }
  const capture = firstCaptureOf(order);
  const held = heldPaymentOf(order);
  if (held) {
    alertDelete(logger, {
      session_id,
      paypal_order_id: orderId,
      authorization_id: capture ? authorizationOf(order)?.id : held.id,
      capture_id: capture?.id,
    });
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `PayPal order ${orderId} holds ${capture ? 'capture' : 'authorization'} ${String(held.id)} (${String(held.status)}); this payment cannot be replaced while PayPal holds the money; do not pay again`,
      MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID,
    );
  }
  if (capture) {
    return;
  }
  const active = capturableAuthorizationOf(order);
  if (active) {
    try {
      await voidAuthorization(client, requireString(data, 'session_id'), active.id);
      logger.info(`[paypal] Voided authorization ${String(active.id)} of deleted session ${session_id}`);
    } catch (error) {
      failed(error);
    }
  }
}
