import { BigNumber, MathBN, MedusaError, PaymentActions } from '@medusajs/framework/utils';

import type { PaymentLinkCollection } from './collections';

type PaymentLinkSession = NonNullable<NonNullable<PaymentLinkCollection['payment_sessions']>[number]>;

const PAYPAL_INTENT_CAPTURE = 'CAPTURE';

function sessionOfProvider(collection: PaymentLinkCollection, providerId: string) {
  return (collection.payment_sessions ?? []).find((candidate) => candidate?.provider_id === providerId);
}

function coversOpenAmount(session: PaymentLinkSession, collection: PaymentLinkCollection): boolean {
  const sameAmount = MathBN.eq(session.amount, collection.amount);
  const sameCurrency = session.currency_code.toLowerCase() === collection.currency_code.toLowerCase();
  return sameAmount && sameCurrency;
}

// What PayPalPayment of the storefront needs from the PayPal payment data
export function storefrontSessionOf(data: Record<string, unknown> | null | undefined) {
  const disableFunding = data?.['disable_funding'];
  return {
    paypal_order_id: data?.['paypal_order_id'],
    intent: data?.['intent'],
    ...(disableFunding !== undefined && { disable_funding: disableFunding }),
  };
}

export function pendingSessionOf(collection: PaymentLinkCollection, providerId: string) {
  const session = sessionOfProvider(collection, providerId);
  return session?.status === 'pending' ? session : undefined;
}

export function pendingSessionOfOpenAmount(collection: PaymentLinkCollection, providerId: string) {
  const session = pendingSessionOf(collection, providerId);
  return session && coversOpenAmount(session, collection) ? session : undefined;
}

export function completionOfMatchingSession(collection: PaymentLinkCollection, providerId: string) {
  const session = sessionOfProvider(collection, providerId);
  if (!session) {
    throw new MedusaError(
      MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      'No PayPal payment was started for this payment link',
    );
  }
  if (!coversOpenAmount(session, collection)) {
    throw new MedusaError(
      MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
      'The PayPal payment does not match the open amount; start a new payment',
    );
  }
  return {
    session_id: session.id,
    amount: new BigNumber(session.amount).numeric,
    action: session.data?.['intent'] === PAYPAL_INTENT_CAPTURE ? PaymentActions.SUCCESSFUL : PaymentActions.AUTHORIZED,
  };
}
