import type { ILockingModule } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

export const REFUND_BUSY_CODE = 'payment_refund_busy';
const REFUND_LOCK_TIMEOUT_SECONDS = 30;

// Medusa reads payment.data before the provider refund and replaces it afterwards: overlapping refunds lose a refund id.
// Only the plugin takes this key and only inside this call, so execute is enough: on Postgres it is an advisory lock that
// ends with the connection, where an acquire row of a crashed process would block the payment for good
export async function refundPaymentExclusively<T>(
  locking: Pick<ILockingModule, 'execute'>,
  paymentId: string,
  refund: () => Promise<T>,
  logger?: { warn: (message: string) => void },
): Promise<T> {
  const key = `payment-refund:${paymentId}`;
  const attempt: { started: boolean; done?: { result: T } } = { started: false };
  try {
    return await locking.execute(
      key,
      () => {
        attempt.started = true;
        return refund().then((result) => {
          attempt.done = { result };
          return result;
        });
      },
      { timeout: REFUND_LOCK_TIMEOUT_SECONDS },
    );
  } catch (error) {
    // The locking providers word "not acquired" differently, so no text is read: an execute that fails before the
    // refund started never held the lock; an error of the refund passes on unchanged
    if (attempt.done) {
      // the refund is done and answered: a lock that cannot be released must not turn it into an error
      logger?.warn(`[paypal] lock ${key} could not be released after the refund: ${String(error)}`);
      return attempt.done.result;
    }
    if (attempt.started) {
      throw error;
    }
    logger?.warn(`[paypal] lock ${key} not acquired: ${String(error)}`);
    throw Object.assign(
      new MedusaError(
        MedusaError.Types.CONFLICT,
        `Another refund of payment ${paymentId} is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key`,
        REFUND_BUSY_CODE,
      ),
      { cause: error },
    );
  }
}
