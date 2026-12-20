import type { ILockingModule, IPaymentModuleService, RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { heldPaymentOf, isUnknownToPayPal, pathId } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { executeLocked } from './execute-locked';
import type { SessionWriter } from './funding-source';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
type PayPal = { request: (operation: string, method: 'GET', path: string) => Promise<PayPalOrder> };
type Session = { id: string; provider_id: string; data: Record<string, unknown> | null } | null;
type Deps = {
  query: Query;
  paypal: PayPal | undefined;
  locking: Pick<ILockingModule, 'acquire' | 'release'>;
  payment: IPaymentModuleService;
};

export type PaymentHolder = 'cart' | 'payment_collection';

const SESSION_FIELDS = ['id', 'provider_id', 'data'];
const LOCK_TIMEOUT_SECONDS = 30;
const CART_REFUSAL =
  'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again';
const ORDER_STATUSES_BEFORE_PAYMENT = new Set(['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED']);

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

// The provider marks a session before it asks PayPal for money. Medusa merges session data on every write, so the
// mark stays after PayPal's answer; that costs nothing, as a settled session is checked by its status anyway
function isMarked(session: Session): boolean {
  return session?.provider_id === PAYPAL_PROVIDER_ID && typeof session.data?.['payment_requested_at'] === 'string';
}

// Unpaid sessions without the mark stay unchecked on purpose, so cart changes before the charge cost no PayPal call
function paidPayPalOrderIdOf(session: Session): string[] {
  const orderId = session?.data?.['paypal_order_id'];
  const paid =
    session?.provider_id === PAYPAL_PROVIDER_ID &&
    (isMarked(session) || !ORDER_STATUSES_BEFORE_PAYMENT.has(String(session.data?.['status'])));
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

async function assertNoneHeldAndUnmark(deps: Deps, holder: PaymentHolder, id: string): Promise<void> {
  const sessions = await sessionsOfOpenCart(deps.query, holder, id);
  await assertNoneHeld(deps.paypal, sessions, CART_REFUSAL);
  const unmarked = sessions
    .flatMap((session) => (session && isMarked(session) ? [session] : []))
    .map(async (session) => {
      // only null removes a key from the merged session data
      const data = { ...session.data, payment_requested_at: null };
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SessionWriter
      await (deps.payment as unknown as SessionWriter).updatePaymentSessions({ id: session.id, data });
    });
  await Promise.all(unmarked);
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
  // A charge runs under the completion lock; checked outside it, PayPal could take the money right after the check
  await executeLocked(deps.locking, id, async () => assertNoneHeldAndUnmark(deps, holder, id), {
    timeout: LOCK_TIMEOUT_SECONDS,
  });
}
