import { PaymentCollectionStatus as Status } from '@medusajs/framework/utils';

export type PaymentLinkStatus = 'open' | 'paid' | 'partially_paid';

const OPEN = new Set<string>([Status.NOT_PAID, Status.AWAITING]);
const PAID = new Set<string>([Status.AUTHORIZED, Status.COMPLETED]);
const PARTIALLY_PAID = new Set<string>([Status.PARTIALLY_AUTHORIZED, Status.PARTIALLY_CAPTURED]);

export function paymentLinkStatusOf(collectionStatus: string): PaymentLinkStatus | undefined {
  if (OPEN.has(collectionStatus)) {
    return 'open';
  }
  if (PARTIALLY_PAID.has(collectionStatus)) {
    return 'partially_paid';
  }
  return PAID.has(collectionStatus) ? 'paid' : undefined;
}
