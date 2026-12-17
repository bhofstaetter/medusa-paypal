import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alert = {
  kind: 'authorization-without-session',
  reference: 'AUTH1',
  ids: { authorization_id: 'AUTH1' },
  amount: { currency_code: 'EUR', value: '10.50' },
};

describe('paypalAlertNotificationsOf for an authorization without session', () => {
  it('tells to check other shops and apps on the PayPal account before voiding it in PayPal', () => {
    const [feed] = paypalAlertNotificationsOf(alert, undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n').slice(0, 2)).toEqual([
      'PayPal hält eine Autorisierung (CREATED), deren Zahlungssitzung die Datenbank dieses Shops nicht kennt. Sie kann zu einem anderen Shop oder einer anderen App auf demselben PayPal-Konto gehören, darum storniert der Abgleich sie nicht; das Geld des Käufers bleibt reserviert, bis sie storniert wird oder nach 29 Tagen verfällt.',
      'Was tun: prüfen, ob ein anderer Shop, eine andere App oder ein Testaufbau dasselbe PayPal-Konto nutzt und sie dort hingehört (custom_field unten). Gehört sie nirgends hin, in PayPal stornieren (Aktivität → Stornieren) und den Käufer bei Bedarf neu bestellen lassen.',
    ]);
  });
});
