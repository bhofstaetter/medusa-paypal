import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alert = {
  kind: 'authorization-without-session',
  reference: 'AUTH1',
  ids: { authorization_id: 'AUTH1' },
  amount: { currency_code: 'EUR', value: '10.50' },
};

describe('paypalAlertNotificationsOf for an authorization without session', () => {
  it('tells to do nothing unless another shop shares the PayPal account', () => {
    const [feed] = paypalAlertNotificationsOf(alert, undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n').slice(0, 2)).toEqual([
      'PayPal führte eine Autorisierung ohne bekannte Zahlungssitzung; der Abgleich hat sie bereits storniert.',
      'Was tun: nichts, solange kein anderer Shop dasselbe PayPal-Konto nutzt; sonst dort prüfen, ob eine Bestellung ihre Zahlung verloren hat.',
    ]);
  });
});
