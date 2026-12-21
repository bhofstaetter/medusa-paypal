import type { CartDTO, PaymentCollectionDTO, PaymentDTO } from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import { AbandonableOrder, holdsNoMoney } from '../../../providers/paypal/client';
import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { paymentLinkRefusal } from './conflict';
import { Metadata } from './query-schemas';
import { isPaymentLinkCollection } from './token';

const Dated = z.union([z.string(), z.date()]).nullish();

const PaymentRow = z.object({
  id: z.string(),
  provider_id: z.string().nullish(),
  captured_at: Dated,
  canceled_at: Dated,
  data: Metadata,
}) satisfies z.ZodType<
  QueriedRow<Pick<PaymentDTO, 'id'>> &
    Nullish<QueriedRow<Pick<PaymentDTO, 'provider_id' | 'captured_at' | 'canceled_at' | 'data'>>>
>;

export const AbandonableCollectionRow = z.object({
  id: z.string(),
  status: z.string().nullish(),
  amount: QueriedMoney,
  currency_code: z.string(),
  metadata: Metadata,
  cart: z.object({ id: z.string() }).nullish(),
  payments: z.array(PaymentRow.nullable()).nullish(),
}) satisfies z.ZodType<
  QueriedRow<Pick<PaymentCollectionDTO, 'id' | 'amount' | 'currency_code'>> &
    Nullish<QueriedRow<Pick<PaymentCollectionDTO, 'status' | 'metadata'>>> & {
      cart?: Pick<CartDTO, 'id'> | null | undefined;
    }
>;

export type AbandonableCollection = z.infer<typeof AbandonableCollectionRow>;

const CAPTURED_AUTHORIZATIONS = new Set(['CAPTURED', 'PARTIALLY_CAPTURED']);
const LIVE_AUTHORIZATIONS = new Set(['CREATED', 'PENDING']);
const NOTHING_CHANGED = 'Nothing was changed.';

function assertAuthorizedLinkOnly(collection: AbandonableCollection, orderCanceled: boolean) {
  if (!isPaymentLinkCollection(collection.metadata)) {
    throw paymentLinkRefusal(`This is not a payment-link payment. ${NOTHING_CHANGED}`);
  }
  if (collection.cart) {
    throw paymentLinkRefusal(
      `This payment also belongs to the checkout of a cart, not only to a payment link. ${NOTHING_CHANGED}`,
    );
  }
  if (orderCanceled) {
    throw paymentLinkRefusal(`The order is canceled. ${NOTHING_CHANGED}`);
  }
  if (collection.status !== 'authorized') {
    throw paymentLinkRefusal(
      `The payment of the link is not stuck: it is not recorded as authorized. ${NOTHING_CHANGED}`,
    );
  }
}

export function stuckPaymentOf(collection: AbandonableCollection, orderCanceled: boolean) {
  assertAuthorizedLinkOnly(collection, orderCanceled);
  const payments = collection.payments ?? [];
  const [payment] = payments;
  if (payments.length !== 1 || !payment) {
    throw paymentLinkRefusal(`The link does not have exactly one payment. ${NOTHING_CHANGED}`);
  }
  if (payment.captured_at) {
    throw paymentLinkRefusal(`The payment has already been captured. ${NOTHING_CHANGED}`);
  }
  const paypalOrderId = payment.data?.['paypal_order_id'];
  if (payment.provider_id !== PAYPAL_PROVIDER_ID) {
    throw paymentLinkRefusal(`The payment is not from PayPal. ${NOTHING_CHANGED}`);
  }
  if (typeof paypalOrderId !== 'string' || paypalOrderId === '') {
    throw paymentLinkRefusal(`No PayPal order is stored for the payment. ${NOTHING_CHANGED}`);
  }
  return { payment_id: payment.id, paypal_order_id: paypalOrderId, canceled: Boolean(payment.canceled_at) };
}

type Authorization = NonNullable<
  NonNullable<NonNullable<z.output<typeof AbandonableOrder>['purchase_units']>[number]['payments']>['authorizations']
>[number];

const unclearStatusRefusalOf = (status: string | undefined) =>
  `The status of the authorization at PayPal (${status}) is unclear.`;

function refusalOfAuthorization({ status, expiration_time }: Authorization, now: Date): string | undefined {
  if (status === undefined) {
    return unclearStatusRefusalOf(status);
  }
  if (holdsNoMoney({ status, expiration_time }, now)) {
    return undefined;
  }
  if (status === 'CREATED' && Date.parse(expiration_time ?? '') <= now.getTime()) {
    return 'The authorization has expired, but because of possible clock skew it counts as dead only one hour after expiry; try again in an hour.';
  }
  if (CAPTURED_AUTHORIZATIONS.has(status)) {
    return 'The authorization has already been (partially) captured at PayPal.';
  }
  return LIVE_AUTHORIZATIONS.has(status)
    ? `The authorization is still valid at PayPal (status ${status}) and can still be captured. Please trigger the capture.`
    : unclearStatusRefusalOf(status);
}

export function lostAuthorizationRefusalOf(order: z.output<typeof AbandonableOrder>, now: Date): string | undefined {
  const payments = order.purchase_units?.[0]?.payments;
  if (payments?.captures?.length) {
    return 'PayPal has captured money for this payment or started a capture (a pending or declined one counts too); nothing is canceled until that is resolved.';
  }
  const authorizations = payments?.authorizations ?? [];
  if (authorizations.length === 0) {
    return 'PayPal lists no authorization for this payment; the state is ambiguous.';
  }
  return authorizations.map((authorization) => refusalOfAuthorization(authorization, now)).find(Boolean);
}
