import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { executeLocked } from './execute-locked';

export const REFUND_BUSY_CODE = 'payment_refund_busy';
const REFUND_LOCK_TIMEOUT_SECONDS = 30;

// Medusa reads payment.data before the provider refund and replaces it afterwards: overlapping refunds lose a refund id
export function refundPaymentExclusively<T>(
  locking: Pick<ILockingModule, 'acquire' | 'release'>,
  paymentId: string,
  refund: () => Promise<T>,
  logger?: { warn: (message: string) => void },
): Promise<T> {
  const busy = () =>
    new MedusaError(
      MedusaError.Types.CONFLICT,
      `Another refund of payment ${paymentId} is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key`,
      REFUND_BUSY_CODE,
    );
  return executeLocked(locking, `payment-refund:${paymentId}`, refund, {
    timeout: REFUND_LOCK_TIMEOUT_SECONDS,
    busy,
    logger,
  });
}
