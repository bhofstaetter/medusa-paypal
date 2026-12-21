import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alertOf = (kind: string) => ({
  kind,
  reference: 'payses_1',
  ids: { session_id: 'payses_1', paypal_order_id: 'PAYPAL1' },
  amount: { currency_code: 'EUR', value: '10.50' },
});

describe('paypalAlertNotificationsOf for declined payments', () => {
  it.each([
    ['receiving-limit-exceeded', 'Empfangslimit des PayPal-Kontos'],
    ['payment-link-declined', 'Zahlungslink abgelehnt'],
  ])('mails %s with its meaning', (kind, meaning) => {
    const notifications = paypalAlertNotificationsOf(alertOf(kind), 'ops@example.com', 'de');

    expect(notifications.map(({ channel }) => channel)).toEqual(['feed', 'email']);
    const text: unknown = expect.stringContaining(meaning);
    expect(notifications[1]?.data).toMatchObject({ text });
  });
});
