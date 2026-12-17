import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';

import { heldPaymentOf, pathId } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { PAYPAL_PROVIDER_ID } from './provider';

type Query = Pick<RemoteQueryFunction, 'graph'>;
type PayPal = { request: (operation: string, method: 'GET', path: string) => Promise<PayPalOrder> };
type Session = { provider_id: string; data: Record<string, unknown> | null } | null;

export type PaymentHolder = 'cart' | 'payment_collection';

const SESSION_FIELDS = ['provider_id', 'data'];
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

// Unbezahlte Sessions bleiben bewusst ungeprüft; ein Einzug mit verlorener Antwort bleibt so unerkannt, deletePayment fängt ihn ab
function paidPayPalOrderIdOf(session: Session): string[] {
  const orderId = session?.data?.['paypal_order_id'];
  const paid =
    session?.provider_id === PAYPAL_PROVIDER_ID && !ORDER_STATUSES_BEFORE_PAYMENT.has(String(session.data?.['status']));
  return paid && typeof orderId === 'string' ? [orderId] : [];
}

async function holdsMoneyAtPayPal(paypal: PayPal, orderId: string): Promise<boolean> {
  const order = await paypal.request('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`);
  return heldPaymentOf(order) !== undefined;
}

// Medusa hebt den Collection-Betrag vor dem Löschen der Sessions an und setzt ihn nicht zurück, wenn deletePayment wirft
export async function assertPayPalHoldsNoPaymentOf(
  deps: { query: Query; paypal: PayPal | undefined },
  holder: PaymentHolder,
  id: string,
): Promise<void> {
  const orderIds = (await sessionsOfOpenCart(deps.query, holder, id)).flatMap(paidPayPalOrderIdOf);
  const { paypal } = deps;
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
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      'PayPal already holds a payment for this cart. The cart cannot be changed until the order is placed; please do not pay again',
      'paypal_payment_held',
    );
  }
}
