import { isDeepStrictEqual } from 'node:util';

import type { CartDTO, CartWorkflowDTO, PaymentCollectionDTO, PaymentSessionDTO } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow, Related } from '../../../shared/queried-money';
import { shippingAddressOf } from './checkout-details';
import { PAYPAL_PROVIDER_ID } from './provider';

export const PaymentSession = z.object({
  id: z.string(),
  provider_id: z.string(),
  amount: QueriedMoney,
  currency_code: z.string(),
  data: z.record(z.string(), z.unknown()).nullish(),
}) satisfies z.ZodType<
  QueriedRow<Pick<PaymentSessionDTO, 'id' | 'provider_id' | 'amount' | 'currency_code'>> &
    Nullish<Pick<PaymentSessionDTO, 'data'>>
>;

const CollectionSessions = z.object({ payment_sessions: z.array(PaymentSession).nullish() }) satisfies z.ZodType<
  Nullish<Related<Pick<PaymentCollectionDTO, 'payment_sessions'>, z.infer<typeof PaymentSession>>>
>;

export const CartToComplete = z.object({
  id: z.string(),
  total: QueriedMoney,
  currency_code: z.string(),
  shipping_address: z.record(z.string(), z.unknown()).nullish(),
  payment_collection: CollectionSessions.nullish(),
}) satisfies z.ZodType<
  QueriedRow<Pick<CartDTO, 'id' | 'total' | 'currency_code'>> &
    Nullish<Related<Pick<CartDTO, 'shipping_address'>, Record<string, unknown>>> &
    Nullish<Related<Pick<CartWorkflowDTO, 'payment_collection'>, z.infer<typeof CollectionSessions>>>
>;

type PaymentSession = z.infer<typeof PaymentSession>;
type CartToComplete = z.infer<typeof CartToComplete>;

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
