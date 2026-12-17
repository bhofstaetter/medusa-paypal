export type PaymentLinkStatus = 'open' | 'paid' | 'partially_paid';

const OPEN = new Set(['not_paid', 'awaiting']);
const PAID = new Set(['authorized', 'completed']);
const PARTIALLY_PAID = new Set(['partially_authorized', 'partially_captured']);

export function paymentLinkStatusOf(collectionStatus: string): PaymentLinkStatus | undefined {
  if (OPEN.has(collectionStatus)) {
    return 'open';
  }
  if (PARTIALLY_PAID.has(collectionStatus)) {
    return 'partially_paid';
  }
  return PAID.has(collectionStatus) ? 'paid' : undefined;
}
