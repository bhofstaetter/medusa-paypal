type PaymentCollectionView = { status: string; amount: number | string; currency_code: string };

const OPEN_STATUSES = new Set(['not_paid', 'awaiting']);

export function openPaymentCollectionOf(collections: PaymentCollectionView[] | undefined) {
  return collections?.find(({ status, amount }) => OPEN_STATUSES.has(status) && Number(amount) > 0);
}
