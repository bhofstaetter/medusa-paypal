import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

describe('dispute alert', () => {
  it('tells the shop what to do about a new dispute', () => {
    const [, mail] = paypalAlertNotificationsOf(
      { kind: 'CUSTOMER.DISPUTE.CREATED', reference: 'WH-1', ids: { resource_id: 'PP-D-1', capture_id: 'CAP1' } },
      'ops@example.com',
      'de',
    );

    expect(mail?.data?.['text']).toEqual(expect.stringContaining('Käufer hat bei PayPal einen Streitfall eröffnet'));
    expect(mail?.data?.['text']).toEqual(expect.stringContaining('nicht versenden'));
    expect(mail?.data?.['text']).toEqual(
      expect.stringContaining(
        'Die Bestellung bis zur Klärung weder stornieren (das erstattet) noch im Admin erstatten; den Fall in PayPal führen und die Bestellung mit einer Notiz kennzeichnen.',
      ),
    );
    expect(mail?.data?.['text']).toEqual(expect.stringContaining('fristgerecht'));
    expect(mail?.data?.['text']).toEqual(expect.stringContaining('Versandnachweis'));
    expect(mail?.data?.['text']).toEqual(expect.stringContaining('capture_id: CAP1'));
  });
});
