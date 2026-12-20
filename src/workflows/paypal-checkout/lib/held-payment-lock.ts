import type { ILockingModule, RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import {
  hasAskedForMoney,
  heldPaymentOf,
  isUnknownToPayPal,
  mayHoldMoney,
  pathId,
} from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { executeLocked } from './execute-locked';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
type PayPal = { request: (operation: string, method: 'GET', path: string) => Promise<PayPalOrder> };
type Session = { id: string; provider_id: string; data: Record<string, unknown> | null } | null;
type Deps = {
  query: Query;
  paypal: PayPal | undefined;
  locking: Pick<ILockingModule, 'acquire' | 'release'>;
};

export type PaymentHolder = 'cart' | 'payment_collection';

const SESSION_FIELDS = ['id', 'provider_id', 'data'];
const LOCK_TIMEOUT_SECONDS = 30;
const CART_REFUSAL =
  'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again';

async function sessionsOfOpenCart(query: Query, holder: PaymentHolder, id: string): Promise<Session[]> {
  if (holder === 'cart') {
    const { data } = await query.graph({
      entity: 'cart',
      fields: ['completed_at', ...SESSION_FIELDS.map((field) => `payment_collection.payment_sessions.${field}`)],
      filters: { id },
    });
    return data[0]?.completed_at ? [] : (data[0]?.payment_collection?.payment_sessions ?? []);
  }
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.completed_at', ...SESSION_FIELDS.map((field) => `payment_sessions.${field}`)],
    filters: { id },
  });
  return data[0]?.cart?.completed_at ? [] : (data[0]?.payment_sessions ?? []);
}

function isMarked(session: Session): boolean {
  return session?.provider_id === PAYPAL_PROVIDER_ID && hasAskedForMoney(session.data);
}

// Unpaid sessions without the mark stay unchecked on purpose, so cart changes before the charge cost no PayPal call
function paidPayPalOrderIdOf(session: Session): string[] {
  const orderId = session?.data?.['paypal_order_id'];
  const paid = session?.provider_id === PAYPAL_PROVIDER_ID && mayHoldMoney(session.data);
  return paid && typeof orderId === 'string' ? [orderId] : [];
}

async function holdsMoneyAtPayPal(paypal: PayPal, orderId: string): Promise<boolean> {
  const order = await paypal
    .request('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`)
    .catch((error: unknown) => {
      if (isUnknownToPayPal(error)) {
        return undefined;
      }
      throw error;
    });
  return order !== undefined && heldPaymentOf(order) !== undefined;
}

async function assertNoneHeld(paypal: PayPal | undefined, sessions: Session[], refusal: string): Promise<void> {
  const orderIds = sessions.flatMap(paidPayPalOrderIdOf);
  if (orderIds.length === 0) {
    return;
  }
  if (!paypal) {
    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      'PayPal is not set up in medusa-config.ts, so the PayPal payment cannot be checked; nothing was changed',
    );
  }
  const held = await Promise.all(orderIds.map(async (orderId) => holdsMoneyAtPayPal(paypal, orderId)));
  if (held.includes(true)) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, refusal, 'paypal_payment_held');
  }
}

// Medusa hebt den Collection-Betrag vor dem Löschen der Sessions an und setzt ihn nicht zurück, wenn deletePayment wirft
export async function assertPayPalHoldsNoPaymentOf(
  deps: Deps,
  holder: PaymentHolder,
  id: string,
  refusal = CART_REFUSAL,
): Promise<void> {
  const sessions = await sessionsOfOpenCart(deps.query, holder, id);
  // A new payment session replaces the marked one: Medusa deletes it under its cart lock and deletePayment asks PayPal
  // again, so this early refusal needs no lock and leaves the mark alone
  if (holder === 'payment_collection' || !sessions.some(isMarked)) {
    await assertNoneHeld(deps.paypal, sessions, refusal);
    return;
  }
  // A charge runs under the completion lock; checked outside it, PayPal could take the money right after the check.
  // The mark stays, as a capture whose answer was lost can still land at PayPal after this check
  await executeLocked(
    deps.locking,
    id,
    async () => assertNoneHeld(deps.paypal, await sessionsOfOpenCart(deps.query, holder, id), CART_REFUSAL),
    {
      timeout: LOCK_TIMEOUT_SECONDS,
    },
  );
}
