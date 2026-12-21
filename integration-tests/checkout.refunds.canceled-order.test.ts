import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { expect, it } from 'vitest';

import { paymentById } from '../.medusa/server/src/workflows/paypal-checkout/payment-owners';
import { anyString } from '../src/providers/paypal/_testing';
import { captureIntentCheckoutSuite } from './checkout-suite';
import { first, loginAsAdmin } from './helpers';
import { capturedPayPalOrder, eventsBesidesRowEventsFromNow, refundsOfPayment } from './stored-refunds';

const bookedTransactions = z.array(z.object({ order_id: z.string(), reference_id: z.string() }));

captureIntentCheckoutSuite(({ api, getContainer, store }) => {
  async function canceledOrderWithRefundsMissingInTheOrder(keys: string[]) {
    const { payment, orderId } = await capturedPayPalOrder(api, store, getContainer());
    for (const idempotency_key of keys) {
      // oxlint-disable-next-line no-await-in-loop -- overlapping refunds of one payment lose a refund id (exclusive-refund.ts)
      await getContainer()
        .resolve(Modules.PAYMENT)
        .refundPayment({ payment_id: payment.id, amount: 5, idempotency_key });
    }
    await getContainer().resolve(Modules.ORDER).cancel(orderId);
    const refunds = await refundsOfPayment(getContainer(), payment.id);
    const refundIdOf = (key: string) => first(refunds.filter((refund) => refund.idempotency_key === key)).id;
    return { payment, orderId, refunds, refundIdOf };
  }

  it('refunds the payment of a canceled order, which the route of Medusa refuses (credit line), with the workflow, books only the new refund in the order and answers 200 with the asked fields of the payment', async () => {
    const { payment, orderId, refunds } = await canceledOrderWithRefundsMissingInTheOrder(['k_old']);
    const headers = await loginAsAdmin(api, getContainer());
    const [admin] = await getContainer().resolve(Modules.USER).listUsers();

    const refunded = await api.post(
      `/admin/payments/${payment.id}/refund?fields=id,amount`,
      { amount: 5, note: 'n' },
      { headers },
    );

    const stored = await refundsOfPayment(getContainer(), payment.id);
    const created = stored.filter(({ id }) => !refunds.some((refund) => refund.id === id));
    expect(refunds).toMatchObject([{ idempotency_key: 'k_old' }]);
    expect(stored.filter(({ id }) => refunds.some((refund) => refund.id === id))).toEqual(refunds);
    expect(created).toEqual([
      {
        id: anyString(),
        payment_id: payment.id,
        created_by: admin?.id,
        amount: 5,
        note: 'n',
        idempotency_key: null,
      },
    ]);
    const booked = await getContainer()
      .resolve(Modules.ORDER)
      .listOrderTransactions({ order_id: orderId, reference: 'refund' });
    expect(bookedTransactions.parse(booked)).toEqual([{ order_id: orderId, reference_id: first(created).id }]);
    expect([refunded.status, refunded.data]).toEqual([
      200,
      { payment: { id: payment.id, amount: Number(payment.data['amount']) } },
    ]);
  });

  it.each([
    [
      'announces the refund when the earlier refund of the same idempotency key is not booked in the order',
      undefined,
      ['payment.refunded'],
    ],
    [
      'announces the refund when the order booked another refund',
      { reference: 'refund', key: 'k_other' },
      ['payment.refunded'],
    ],
    [
      'announces the refund when the order booked the earlier refund as something else than a refund',
      { reference: 'capture', key: 'k_old' },
      ['payment.refunded'],
    ],
    [
      'does not announce a replay whose earlier refund of the same idempotency key is booked in the order',
      { reference: 'refund', key: 'k_old' },
      [],
    ],
  ])('%s', async (_name, booked, emitted) => {
    const { payment, orderId, refundIdOf } = await canceledOrderWithRefundsMissingInTheOrder(['k_other', 'k_old']);
    if (booked) {
      await getContainer()
        .resolve(Modules.ORDER)
        .addOrderTransactions({
          order_id: orderId,
          amount: -5,
          currency_code: 'eur',
          reference: booked.reference,
          reference_id: refundIdOf(booked.key),
        });
    }
    const headers = await loginAsAdmin(api, getContainer());
    const settledEvents = eventsBesidesRowEventsFromNow(getContainer());

    const refunded = await api.post(
      `/admin/payments/${payment.id}/refund?fields=id,amount`,
      { amount: 5, idempotency_key: 'k_old' },
      { headers },
    );

    expect([refunded.status, refunded.data]).toEqual([
      200,
      { payment: { id: payment.id, amount: Number(payment.data['amount']) } },
    ]);
    expect((await settledEvents(emitted.length)).map(({ name }) => name)).toEqual(emitted);
  });

  async function storedPaymentOf(amount: number) {
    const payments = getContainer().resolve(Modules.PAYMENT);
    const collection = await payments.createPaymentCollections({ currency_code: 'eur', amount });
    const session = await payments.createPaymentSession(collection.id, {
      provider_id: 'pp_system_default',
      currency_code: 'eur',
      amount,
      data: {},
    });
    const payment = await payments.authorizePaymentSession(session.id, {});
    return first(payment ? [payment] : []);
  }

  it('returns the asked fields of the payment with the id, not of another payment', async () => {
    await storedPaymentOf(10);
    const asked = await storedPaymentOf(20);
    const query = getContainer().resolve(ContainerRegistrationKeys.QUERY);

    await expect(paymentById(query, asked.id, ['id', 'amount'])).resolves.toEqual({ id: asked.id, amount: 20 });
  });

  it('returns nothing for an unknown payment', async () => {
    await storedPaymentOf(10);
    const query = getContainer().resolve(ContainerRegistrationKeys.QUERY);

    await expect(paymentById(query, 'pay_3', ['id'])).resolves.toBeUndefined();
  });
});
