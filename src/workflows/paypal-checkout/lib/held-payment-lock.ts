import type {
  BigNumberInput,
  CartDTO,
  ILockingModule,
  PaymentCollectionDTO,
  PaymentSessionDTO,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import {
  HeldPaymentOrder,
  hasAskedForMoney,
  heldPaymentOf,
  isUnknownToPayPal,
  mayHoldMoney,
  pathId,
} from '../../../providers/paypal/client';
import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish } from '../../../shared/queried-money';
import { executeLocked } from './execute-locked';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;

type PayPal = {
  request: (
    operation: string,
    method: 'GET',
    path: string,
    options: { schema: typeof HeldPaymentOrder },
  ) => Promise<z.output<typeof HeldPaymentOrder>>;
};
type Deps = {
  query: Query;
  paypal: PayPal | undefined;
  locking: Pick<ILockingModule, 'acquire' | 'release'>;
};

export type PaymentHolder = 'cart' | 'payment_collection';

const SessionRow = z
  .object({ provider_id: z.string().nullish(), data: z.record(z.string(), z.unknown()).nullish() })
  .nullable() satisfies z.ZodType<Nullish<Pick<PaymentSessionDTO, 'provider_id' | 'data'>> | null>;
const SessionRows = z.array(SessionRow).nullish();
const CompletionRow = z.object({ completed_at: z.unknown().optional() }) satisfies z.ZodType<
  Partial<Record<keyof Pick<CartDTO, 'completed_at'>, unknown>>
>;
const CartSessionsRow = CompletionRow.extend({
  payment_collection: z.object({ payment_sessions: SessionRows }).nullish(),
}).optional();
const CollectionSessionsRow = z.object({ cart: CompletionRow.nullish(), payment_sessions: SessionRows }).optional();
const CollectionAmountRow = z.object({ id: z.string(), raw_amount: QueriedMoney }) satisfies z.ZodType<
  Pick<PaymentCollectionDTO, 'id'>
>;
const AmountsRow = z
  .object({ raw_total: QueriedMoney, payment_collection: CollectionAmountRow.nullish() })
  .optional() satisfies z.ZodType<Record<keyof Pick<CartDTO, 'raw_total'>, BigNumberInput> | undefined>;

type Session = z.infer<typeof SessionRow>;

const SESSION_FIELDS = ['id', 'provider_id', 'data'];
const LOCK_TIMEOUT_SECONDS = 30;
const RESTORE_LOCK_TIMEOUT_SECONDS = 2;
const CART_REFUSAL =
  'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again';

async function sessionsOfOpenCart(query: Query, holder: PaymentHolder, id: string): Promise<Session[]> {
  if (holder === 'cart') {
    return sessionsOfCartUnlessCompleted(query, id);
  }
  return sessionsOfCollectionUnlessCartCompleted(query, id);
}

async function sessionsOfCartUnlessCompleted(query: Query, id: string): Promise<Session[]> {
  const { data } = await query.graph({
    entity: 'cart',
    fields: ['completed_at', ...SESSION_FIELDS.map((field) => `payment_collection.payment_sessions.${field}`)],
    filters: { id },
  });
  const cart = CartSessionsRow.parse(data[0]);
  return cart?.completed_at ? [] : (cart?.payment_collection?.payment_sessions ?? []);
}

async function sessionsOfCollectionUnlessCartCompleted(query: Query, id: string): Promise<Session[]> {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: ['cart.completed_at', ...SESSION_FIELDS.map((field) => `payment_sessions.${field}`)],
    filters: { id },
  });
  const collection = CollectionSessionsRow.parse(data[0]);
  return collection?.cart?.completed_at ? [] : (collection?.payment_sessions ?? []);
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
    .request('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`, { schema: HeldPaymentOrder })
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

async function raisedCollectionOf(
  query: Query,
  cartId: string,
): Promise<{ id: string; total: BigNumberInput } | undefined> {
  const { data } = await query.graph({
    entity: 'cart',
    fields: ['total', 'raw_total', 'payment_collection.id', 'payment_collection.raw_amount'],
    filters: { id: cartId },
  });
  const cart = AmountsRow.parse(data[0]);
  const collection = cart?.payment_collection;
  return cart && collection && !MathBN.eq(collection.raw_amount, cart.raw_total)
    ? { id: collection.id, total: cart.raw_total }
    : undefined;
}

async function hasPayPalSession(query: Query, cartId: string): Promise<boolean> {
  const { data } = await query.graph({
    entity: 'cart',
    fields: ['payment_collection.payment_sessions.provider_id'],
    filters: { id: cartId },
  });
  return (CartSessionsRow.parse(data[0])?.payment_collection?.payment_sessions ?? []).some(
    (session) => session?.provider_id === PAYPAL_PROVIDER_ID,
  );
}

// refresh-payment-collection raises the amount next to deleting the old sessions and keeps it when the delete fails: its
// compensation reads no amount (update-payment-collection.js:25-31, 2.24.1 and 2.25.0). A new session or the webhook's
// authorization would meet the raised amount. Runs after Medusa's answer is ready, a failure is only logged.
// A refusal because Medusa's cart lock was busy raised nothing, so the first reads take no lock; the lock waits as long as
// Medusa's cart workflows do (acquireLockStep timeout 2 s, refresh-payment-collection.js:79-81)
// A change that stays partly applied gets its own total too, as Medusa would; payment-matches-cart refuses the old session
export async function restoreCollectionAmountOfCart(
  deps: {
    query: Query;
    locking: Pick<ILockingModule, 'acquire' | 'release'>;
    payment: { updatePaymentCollections: (id: string, data: { amount: BigNumberInput }) => Promise<unknown> };
    logger: { error: (message: string) => void };
  },
  cartId: string,
): Promise<void> {
  const restore = async () => {
    if (!(await hasPayPalSession(deps.query, cartId)) || !(await raisedCollectionOf(deps.query, cartId))) {
      return;
    }
    await executeLocked(
      deps.locking,
      cartId,
      async () => {
        const raised = await raisedCollectionOf(deps.query, cartId);
        if (raised) {
          await deps.payment.updatePaymentCollections(raised.id, { amount: raised.total });
        }
      },
      { timeout: RESTORE_LOCK_TIMEOUT_SECONDS },
    );
  };
  await restore().catch((error: unknown) => {
    deps.logger.error(
      `[paypal] payment collection amount of cart ${cartId} not set back to the cart total: ${String(error)}`,
    );
  });
}
