import { isDeepStrictEqual } from 'node:util';

import type { BigNumberInput } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { shippingAddressOf } from './checkout-details';
import { PAYPAL_PROVIDER_ID } from './provider';

type PaymentSession = {
  id: string;
  provider_id: string;
  amount: BigNumberInput;
  currency_code: string;
  data?: Record<string, unknown> | null;
};

type CartToComplete = {
  id: string;
  total: BigNumberInput;
  currency_code: string;
  shipping_address?: Record<string, unknown> | null;
  payment_collection?: { payment_sessions?: PaymentSession[] | null } | null;
};

const ApprovedCheckout = z.object({
  paypal_checkout: z.object({ shipping_address: z.record(z.string(), z.unknown()).nullish() }),
});

function assertSameAmount(session: PaymentSession, cart: CartToComplete): void {
  const sameAmount = MathBN.eq(session.amount, cart.total);
  const sameCurrency = session.currency_code.toLowerCase() === cart.currency_code.toLowerCase();
  if (!sameAmount || !sameCurrency) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `PayPal payment session ${session.id} (${MathBN.convert(session.amount).toString()} ${session.currency_code}) does not match the cart total (${MathBN.convert(cart.total).toString()} ${cart.currency_code}); start a new payment`,
    );
  }
}

function assertSameShippingAddress(session: PaymentSession, cart: CartToComplete): void {
  const approved = ApprovedCheckout.safeParse(session.data);
  const sameAddress =
    approved.success &&
    isDeepStrictEqual(approved.data.paypal_checkout.shipping_address ?? null, shippingAddressOf(cart));
  if (!sameAddress) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `PayPal payment session ${session.id}: the shipping address changed after PayPal approval; start a new payment`,
    );
  }
}

export function assertPayPalSessionsMatchCart(cart: CartToComplete): void {
  const sessions = cart.payment_collection?.payment_sessions ?? [];
  for (const session of sessions.filter((candidate) => candidate.provider_id === PAYPAL_PROVIDER_ID)) {
    assertSameAmount(session, cart);
    assertSameShippingAddress(session, cart);
  }
}
