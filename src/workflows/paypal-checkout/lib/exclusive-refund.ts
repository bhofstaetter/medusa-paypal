import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

export const REFUND_BUSY_CODE = 'payment_refund_busy';
const REFUND_LOCK_TIMEOUT_SECONDS = 30;
// message of the in-memory and the Redis locking provider of @medusajs/locking 2.23.2 when execute waits too long
const LOCK_TIMEOUT_MESSAGE = 'Timed-out acquiring lock.';

// Medusa reads payment.data before the provider refund and replaces it afterwards: overlapping refunds lose a refund id
export async function refundPaymentExclusively<T>(
  locking: Pick<ILockingModule, 'execute'>,
  paymentId: string,
  refund: () => Promise<T>,
): Promise<T> {
  const attempt = { started: false };
  const startRefund = () => {
    attempt.started = true;
    return refund();
  };
  try {
    return await locking.execute(`payment-refund:${paymentId}`, startRefund, { timeout: REFUND_LOCK_TIMEOUT_SECONDS });
  } catch (error) {
    const lockTimedOut = !attempt.started && error instanceof Error && error.message === LOCK_TIMEOUT_MESSAGE;
    if (!lockTimedOut) {
      throw error;
    }
    throw new MedusaError(
      MedusaError.Types.CONFLICT,
      `Another refund of payment ${paymentId} is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key`,
      REFUND_BUSY_CODE,
    );
  }
}
