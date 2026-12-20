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

export function paymentLinkBusy() {
  return new MedusaError(MedusaError.Types.CONFLICT, BUSY_MESSAGE, PAYMENT_LINK_BUSY_CODE);
}

// A lock that was not acquired is turned into paymentLinkBusy where it is taken (steps/acquire-lock.ts, issue-token.ts)
export function paymentLinkConflictBodyOf(error: unknown, busyMessage = BUSY_MESSAGE) {
  if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) {
    if (error.code === PAYMENT_LINK_CONFLICT_CODE) {
      return { code: error.code, type: error.type, message: error.message };
    }
    if (error.code === PAYMENT_LINK_BUSY_CODE) {
      return { code: error.code, type: error.type, message: busyMessage };
    }
  }
  return undefined;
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
