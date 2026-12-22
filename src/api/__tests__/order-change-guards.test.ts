import type { PaymentSessionDTO } from '@medusajs/framework/types';
import { describe, expect, it } from 'vitest';

import { sendThroughGuards, shopOf } from './guarded-request';

const PAYPAL = 'pp_paypal_paypal';

const authorizedOnly = { provider_id: PAYPAL, captured_at: null, canceled_at: null };
const captured = { ...authorizedOnly, captured_at: '2026-01-10T12:00:00Z' };

type Session = Pick<PaymentSessionDTO, 'id' | 'provider_id' | 'status'>;

function shopWithOrder(payment: typeof authorizedOnly | typeof captured, openSessions: Session[] = []) {
  const collection = {
    id: 'paycol_1',
    status: 'not_paid',
    cart: null,
    payments: [payment],
    payment_sessions: openSessions,
  };
  const sessions = {
    listPaymentSessions: ({ id: ids }: { id: string[] }) =>
      Promise.resolve(collection.payment_sessions.filter(({ id }) => ids.includes(id))),
    deletePaymentSession: (deleted: string) => {
      collection.payment_sessions = collection.payment_sessions.filter(({ id }) => id !== deleted);
      return Promise.resolve();
    },
  };
  const shop = shopOf(
    {
      order: [{ id: 'order_1', payment_collections: [collection] }],
      order_claim: [{ id: 'claim_1', order_id: 'order_1' }],
      order_exchange: [{ id: 'exchange_1', order_id: 'order_1' }],
      return: [
        { id: 'return_1', order_id: 'order_1' },
        { id: 'return_without_order', order_id: null },
      ],
    },
    sessions,
  );
  return { ...shop, collection };
}

describe('change of an order that PayPal paid', () => {
  it.each([
    'POST /admin/order-edits/order_1/confirm',
    'POST /admin/draft-orders/order_1/edit/confirm',
    'POST /admin/draft-orders/order_1/edit/request',
    'POST /admin/claims/claim_1/request',
    'POST /admin/exchanges/exchange_1/request',
    'POST /admin/returns/return_1/request',
    'POST /admin/returns/return_1/receive/confirm',
  ] as const)('refuses %s while the payment is only authorized, as Medusa would cancel it', async (request) => {
    const { container } = shopWithOrder(authorizedOnly);

    await expect(sendThroughGuards(request, { container })).rejects.toThrow(
      'The PayPal payment of order order_1 is only authorized; capture it first',
    );
  });

  it('deletes the open PayPal session of a captured order, whose amount the change makes stale, and keeps the others', async () => {
    const stripe: Session = { id: 'payses_2', provider_id: 'pp_stripe_stripe', status: 'pending' };
    const { container, collection } = shopWithOrder(captured, [
      { id: 'payses_1', provider_id: PAYPAL, status: 'pending' },
      stripe,
    ]);

    const { sent, atRoute } = await sendThroughGuards('POST /admin/order-edits/order_1/confirm', {
      container,
      answer: { order: 'from medusa' },
      stored: collection,
    });

    expect({ sent, stored: atRoute.stored }).toEqual({
      sent: [{ order: 'from medusa' }],
      stored: { ...collection, payment_sessions: [stripe] },
    });
  });

  it.each(['return_without_order', 'return_unknown'])(
    'leaves %s to Medusa instead of judging it by the payment of another order',
    async (id) => {
      const { container } = shopWithOrder(authorizedOnly);

      const { sent } = await sendThroughGuards(`POST /admin/returns/${id}/request`, { container });

      expect(sent).toEqual([{}]);
    },
  );
});
