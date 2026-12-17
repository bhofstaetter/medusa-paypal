import { describe, expect, it } from 'vitest';

import { enMessages } from '../lib/messages/en';
import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alert = {
  kind: 'capture-without-order',
  reference: 'payses_1',
  ids: { session_id: 'payses_1', capture_id: 'CAP1' },
  amount: { currency_code: 'EUR', value: '10.50' },
};

const descriptionOf = (kind: string) =>
  String(paypalAlertNotificationsOf({ ...alert, kind }, undefined, 'en')[0]?.data?.['description']);

describe('English alert', () => {
  it('gives feed and mail in English with the raw fields for an own mail template', () => {
    const text = [
      'PayPal captured money, but there is no order for it.',
      'What to do: in PayPal, resend the webhook PAYMENT.CAPTURE.COMPLETED for this payment; if no order is created after that, refund the capture in PayPal and inform the buyer.',
      '',
      'Event: capture-without-order',
      'Reference: payses_1',
      'Amount: 10.50 EUR',
      'session_id: payses_1',
      'capture_id: CAP1',
    ].join('\n');

    expect(paypalAlertNotificationsOf(alert, 'ops@example.com', 'en').map(({ data }) => data)).toEqual([
      { title: 'PayPal alert: capture-without-order', description: text },
      {
        subject: 'PayPal alert: capture-without-order',
        text,
        locale: 'en',
        kind: 'capture-without-order',
        reference: 'payses_1',
        ids: alert.ids,
        amount: alert.amount,
      },
    ]);
  });

  it('labels an open amount and names an unknown event in English', () => {
    expect([descriptionOf('refund-not-recorded'), descriptionOf('CUSTOMER.DISPUTE.UPDATED')]).toEqual([
      expect.stringContaining('\nOpen amount: 10.50 EUR\n'),
      expect.stringMatching(/^PayPal reports an event; check the details in the PayPal dashboard\.\n/),
    ]);
  });

  it.each(['capture-without-order', 'refund-not-recorded'])('keys %s the same in every language', (kind) => {
    const keysIn = (locale: 'de' | 'en') =>
      paypalAlertNotificationsOf({ ...alert, kind }, 'ops@example.com', locale).map(
        ({ idempotency_key }) => idempotency_key,
      );

    expect(keysIn('en')).toEqual(keysIn('de'));
  });

  it.each(Object.keys(enMessages.meanings))('tells what to do about %s', (kind) => {
    expect(descriptionOf(kind).split('\n')[1]).toMatch(/^What to do: /);
  });

  it.each(['authorization-lost-at-paypal', 'authorization-lost-at-paypal-payment-link'])(
    'names the voided or denied authorization PayPal reports as the cause of %s',
    (kind) => {
      expect(descriptionOf(kind)).toContain('was voided or denied at PayPal (VOIDED or DENIED)');
    },
  );

  it('names the exception for void-failed so it cannot be read as "void nothing"', () => {
    expect(descriptionOf('void-failed')).toContain(
      'Exception: if the payment (payment_id below) is shown as authorized in the admin on an order that is not canceled (order completion done later, or payment link), do not void anything.',
    );
  });
});
