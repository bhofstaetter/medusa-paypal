import type { BigNumberInput } from '@medusajs/framework/types';

import { holdsNoMoney } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { PAYPAL_PROVIDER_ID } from '../../paypal-checkout';
import { paymentLinkRefusal } from './conflict';
import { isPaymentLinkCollection } from './token';

type Dated = string | Date | null | undefined;

export type AbandonableCollection = {
  id: string;
  status: string;
  amount: BigNumberInput;
  currency_code: string;
  metadata?: Record<string, unknown> | null;
  cart?: { id: string } | null;
  payments?:
    | ({
        id: string;
        provider_id: string;
        captured_at?: Dated;
        canceled_at?: Dated;
        data?: Record<string, unknown> | null;
      } | null)[]
    | null;
};

const CAPTURED_AUTHORIZATIONS = new Set(['CAPTURED', 'PARTIALLY_CAPTURED']);
const LIVE_AUTHORIZATIONS = new Set(['CREATED', 'PENDING']);
const NOTHING_CHANGED = 'Es wurde nichts geändert.';

export function stuckPaymentOf(collection: AbandonableCollection, orderCanceled: boolean) {
  if (!isPaymentLinkCollection(collection.metadata)) {
    throw paymentLinkRefusal(`Das ist keine Zahlungslink-Zahlung. ${NOTHING_CHANGED}`);
  }
  if (collection.cart) {
    throw paymentLinkRefusal(
      `Diese Zahlung gehört auch zur Kasse eines Warenkorbs, nicht allein zu einem Zahlungslink. ${NOTHING_CHANGED}`,
    );
  }
  if (orderCanceled) {
    throw paymentLinkRefusal(`Die Bestellung ist storniert. ${NOTHING_CHANGED}`);
  }
  if (collection.status !== 'authorized') {
    throw paymentLinkRefusal(
      `Die Zahlung des Links hängt nicht: Sie ist nicht als autorisiert vermerkt. ${NOTHING_CHANGED}`,
    );
  }
  const payments = collection.payments ?? [];
  const [payment] = payments;
  if (payments.length !== 1 || !payment) {
    throw paymentLinkRefusal(`Der Link hat nicht genau eine Zahlung. ${NOTHING_CHANGED}`);
  }
  if (payment.captured_at) {
    throw paymentLinkRefusal(`Die Zahlung wurde bereits eingezogen. ${NOTHING_CHANGED}`);
  }
  const paypalOrderId = payment.data?.['paypal_order_id'];
  if (payment.provider_id !== PAYPAL_PROVIDER_ID) {
    throw paymentLinkRefusal(`Die Zahlung ist nicht von PayPal. ${NOTHING_CHANGED}`);
  }
  if (typeof paypalOrderId !== 'string' || paypalOrderId === '') {
    throw paymentLinkRefusal(`Zur Zahlung ist keine PayPal-Order gespeichert. ${NOTHING_CHANGED}`);
  }
  return { payment_id: payment.id, paypal_order_id: paypalOrderId, canceled: Boolean(payment.canceled_at) };
}

type Authorization = NonNullable<
  NonNullable<NonNullable<PayPalOrder['purchase_units']>[number]['payments']>['authorizations']
>[number];

function refusalOfAuthorization(authorization: Authorization, now: Date): string | undefined {
  if (holdsNoMoney(authorization, now)) {
    return undefined;
  }
  if (authorization.status === 'CREATED' && Date.parse(authorization.expiration_time ?? '') <= now.getTime()) {
    return 'Die Autorisierung ist abgelaufen, gilt aber wegen möglicher Uhrenabweichung erst eine Stunde nach Ablauf als tot; in einer Stunde erneut versuchen.';
  }
  if (CAPTURED_AUTHORIZATIONS.has(authorization.status)) {
    return 'Die Autorisierung wurde bei PayPal bereits (teilweise) eingezogen.';
  }
  return LIVE_AUTHORIZATIONS.has(authorization.status)
    ? `Die Autorisierung ist bei PayPal noch gültig (Status ${authorization.status}); sie kann noch eingezogen werden. Bitte den Einzug auslösen.`
    : `Der Status der Autorisierung bei PayPal (${authorization.status}) ist unklar.`;
}

export function lostAuthorizationRefusalOf(order: PayPalOrder, now: Date): string | undefined {
  const payments = order.purchase_units?.[0]?.payments;
  if (payments?.captures?.length) {
    return 'PayPal hat zu dieser Zahlung Geld eingezogen oder einen Einzug begonnen (auch ein ausstehender oder abgelehnter zählt); es wird nichts storniert, bevor das geklärt ist.';
  }
  const authorizations = payments?.authorizations ?? [];
  if (authorizations.length === 0) {
    return 'PayPal listet keine Autorisierung zu dieser Zahlung; der Zustand ist nicht eindeutig.';
  }
  return authorizations.map((authorization) => refusalOfAuthorization(authorization, now)).find(Boolean);
}
