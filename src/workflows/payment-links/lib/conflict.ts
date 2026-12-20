import { MedusaError } from '@medusajs/framework/utils';

const PAYMENT_LINK_CONFLICT_CODE = 'payment_link_conflict';
const PAYMENT_LINK_BUSY_CODE = 'payment_link_busy';

export const ADMIN_BUSY_MESSAGE = 'The payment is being processed by another request. Please try again shortly.';

const BUSY_MESSAGE = 'This payment link is being processed by another request. Please reload the page in a moment.';

export function paymentLinkRefusal(message: string) {
  return new MedusaError(MedusaError.Types.CONFLICT, message, PAYMENT_LINK_CONFLICT_CODE);
}

export function paymentLinkConflict(reason: string) {
  return paymentLinkRefusal(`${reason}. Please reload the page.`);
}

// @medusajs/locking 2.23.2: the Redis provider throws a CONFLICT, the in-memory provider a plain Error with these texts;
// a workflow hands the error on as a plain object, so only its message is read
const IN_MEMORY_LOCK_TEXT = /^(Failed to acquire lock for key|Timed-out acquiring lock)/;

const messageOf = (error: unknown) =>
  typeof error === 'object' && error && 'message' in error && typeof error.message === 'string' ? error.message : '';

// Every other CONFLICT is a lock conflict; its text names the lock key
export function paymentLinkConflictBodyOf(error: unknown, busyMessage = BUSY_MESSAGE) {
  if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) {
    if (error.code === PAYMENT_LINK_CONFLICT_CODE) {
      return { code: error.code, type: error.type, message: error.message };
    }
  } else if (!IN_MEMORY_LOCK_TEXT.test(messageOf(error))) {
    return undefined;
  }
  return { code: PAYMENT_LINK_BUSY_CODE, type: MedusaError.Types.CONFLICT, message: busyMessage };
}

export function answerPaymentLinkConflict(
  logger: { info: (message: string) => void },
  res: { status: (code: number) => { json: (body: object) => unknown } },
  error: unknown,
  busyMessage?: string,
): boolean {
  const body = paymentLinkConflictBodyOf(error, busyMessage);
  if (!body) {
    return false;
  }
  logger.info(body.message);
  res.status(409).json(body);
  return true;
}
