import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alertOf = (kind: string) => ({
  kind,
  reference: 'payses_1',
  ids: { session_id: 'payses_1', capture_id: 'CAP1', payment_id: 'pay_1' },
  amount: { currency_code: 'EUR', value: '10.50' },
});

describe('instruction for a refund PayPal made that Medusa did not record', () => {
  it('tells not to refund an unrecorded PayPal refund in the admin', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('refund-not-recorded'), undefined, 'de');

    expect(feed?.data?.['description']).toContain('Was tun: nicht im Admin erstatten');
  });

  it('tells how to record an unrecorded refund without pointing to a file outside the package', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('refund-not-recorded'), undefined, 'de');

    expect({
      endpoint: String(feed?.data?.['description']).includes(
        'POST /admin/payments/<payment_id>/refund (payment_id unten)',
      ),
      file: String(feed?.data?.['description']).includes('.md'),
    }).toEqual({ endpoint: true, file: false });
  });

  it('tells to record an unrecorded refund through the admin API', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('refund-not-recorded'), undefined, 'de');

    expect(feed?.data?.['description']).toMatch(
      /Admin-API.*paypal-refund:<Erstattungs-Id>:<Betrag>.*als amount genau ihrem Betrag/,
    );
  });

  it('puts the amount sent into the key, also a smaller one Medusa names, so that a key never meets another amount', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('refund-not-recorded'), undefined, 'de');
    const description = String(feed?.data?.['description']);

    expect([
      description.includes('genau diesen Betrag senden, auch im Schlüssel.'),
      description.includes('Zusatz'),
    ]).toEqual([true, false]);
  });
});
