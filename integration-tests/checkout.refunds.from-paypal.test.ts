import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { expect, it } from 'vitest';

import { refundOf } from '../src/providers/paypal/_testing';
import { captureIntentCheckoutSuite } from './checkout-suite';
import { loggedFromNow, runReconciliationJob } from './helpers';
import { capturedPayPalOrder, eventsBesidesRowEventsFromNow, refundsOfPayment } from './stored-refunds';

type PayPalRefund = ReturnType<typeof refundOf>;

function refundAt(id: string, value: string, status = 'COMPLETED'): PayPalRefund {
  const { custom_id: _medusaMarker, ...madeInPayPal } = refundOf(status);
  return { ...madeInPayPal, id, amount: { currency_code: 'EUR', value } };
}

captureIntentCheckoutSuite(({ api, getContainer, store }) => {
  async function orderRefundedInPayPal(
    refunds: PayPalRefund[],
    booked: { amount: number; idempotency_key: string }[] = [],
  ) {
    const { paypal, payment, sessionId } = await capturedPayPalOrder(api, store, getContainer());
    for (const refund of booked) {
      // oxlint-disable-next-line no-await-in-loop -- overlapping refunds of one payment lose a refund id (exclusive-refund.ts)
      await getContainer()
        .resolve(Modules.PAYMENT)
        .refundPayment({ payment_id: payment.id, ...refund });
    }
    paypal.state.payments = { captures: [paypal.capture('PARTIALLY_REFUNDED')], refunds };
    for (const refund of refunds) {
      paypal.routes[`GET /v2/payments/refunds/${String(refund['id'])}`] = { body: refund };
    }
    return { payment, sessionId };
  }

  async function lowerCaptureBelowRefund(paymentId: string) {
    const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION);
    const lowered = await pg('capture')
      .where({ payment_id: paymentId })
      .update({ amount: 1, raw_amount: JSON.stringify({ value: '1', precision: 20 }) });
    expect(lowered).toBe(1);
  }

  async function reconcile(expectedEvents: number) {
    const settledEvents = eventsBesidesRowEventsFromNow(getContainer());
    const logged = loggedFromNow();
    await runReconciliationJob(getContainer());
    return { events: await settledEvents(expectedEvents), logged };
  }

  it('stays quiet when recording closes the whole difference', async () => {
    const { payment } = await orderRefundedInPayPal([refundAt('R1', '2.00')]);

    const { events } = await reconcile(1);

    expect(events).toEqual([{ name: 'payment.refunded', data: { id: payment.id } }]);
  });

  it('records a refund under a key carrying its PayPal amount', async () => {
    const { payment } = await orderRefundedInPayPal([refundAt('R1', '2.00')]);

    await reconcile(1);

    expect(await refundsOfPayment(getContainer(), payment.id)).toMatchObject([
      { idempotency_key: 'paypal-refund:R1:2.00', amount: 2, note: 'PayPal refund R1 recorded from PayPal' },
    ]);
  });

  it('alerts with the refund amount still unrecorded', async () => {
    const { payment, sessionId } = await orderRefundedInPayPal([
      refundAt('R1', '2.00'),
      refundAt('R2', '1.00', 'PENDING'),
    ]);

    const { events } = await reconcile(2);

    const ids: unknown = expect.objectContaining({
      session_id: sessionId,
      payment_id: payment.id,
      capture_id: 'CAP1',
    });
    expect(events).toEqual([
      { name: 'payment.refunded', data: { id: payment.id } },
      {
        name: 'paypal.alert',
        data: {
          kind: 'refund-not-recorded',
          reference: sessionId,
          ids,
          amount: { currency_code: 'EUR', value: '1.00' },
        },
      },
    ]);
  });

  it('alerts with the excess instead of recording a refund that replaces a booked refund failed at PayPal', async () => {
    const failed = { ...refundAt('R1', '3.00', 'FAILED'), custom_id: 'medusa-refund.refund_0' };
    const booked = [{ amount: 3, idempotency_key: 'refund_0' }];
    const { payment } = await orderRefundedInPayPal([failed, refundAt('R2', '4.00')], booked);

    const { events, logged } = await reconcile(1);

    const attempts = [...logged('info'), ...logged('warn')].filter((entry) =>
      /record(?:ed)? PayPal refund/.test(entry),
    );
    expect({ recorded: await refundsOfPayment(getContainer(), payment.id), attempts, events }).toMatchObject({
      recorded: booked,
      attempts: [],
      events: [
        {
          name: 'paypal.alert',
          data: { kind: 'refund-not-recorded', amount: { currency_code: 'EUR', value: '1.00' } },
        },
      ],
    });
  });

  it('alerts when recording fails', async () => {
    const { payment } = await orderRefundedInPayPal([refundAt('R1', '2.00')]);
    await lowerCaptureBelowRefund(payment.id);

    const { events } = await reconcile(1);

    expect(events).toMatchObject([
      { name: 'paypal.alert', data: { kind: 'refund-not-recorded', amount: { value: '2.00' } } },
    ]);
  });

  it('logs the message of a workflow error Medusa rethrows as a plain object', async () => {
    const { payment } = await orderRefundedInPayPal([refundAt('R1', '2.00')]);
    await lowerCaptureBelowRefund(payment.id);

    const { logged } = await reconcile(1);

    expect(logged('warn').filter((entry) => entry.includes('could not record'))).toEqual([
      `[paypal] reconciliation could not record PayPal refund R1 on payment ${payment.id}: You are not allowed to refund more than the captured amount`,
    ]);
  });
});
