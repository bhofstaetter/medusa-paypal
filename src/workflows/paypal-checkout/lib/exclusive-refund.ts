import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { executeOnce } from './execute-once';

export const REFUND_BUSY_CODE = 'payment_refund_busy';
const REFUND_LOCK_TIMEOUT_SECONDS = 30;

// Medusa reads payment.data before the provider refund and replaces it afterwards: overlapping refunds lose a refund id
export async function refundPaymentExclusively<T>(
  locking: Pick<ILockingModule, 'execute'>,
  paymentId: string,
  refund: () => Promise<T>,
  logger?: { warn: (message: string) => void },
): Promise<T> {
  const outcome = await executeOnce(locking, `payment-refund:${paymentId}`, refund, {
    timeout: REFUND_LOCK_TIMEOUT_SECONDS,
    logger,
    // No turn: an admin request must not queue behind session jobs for minutes (a retry would refund twice); it is bounded
    // by this lock's timeout. Admin refunds are rare, so the pool bound is the 5 of the run plus the concurrent admin refunds
    unlimited: true,
  });
  if ('result' in outcome) {
    return outcome.result;
  }
  throw Object.assign(
    new MedusaError(
      MedusaError.Types.CONFLICT,
      `Another refund of payment ${paymentId} is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key`,
      REFUND_BUSY_CODE,
    ),
    { cause: outcome.busy },
  );
}
