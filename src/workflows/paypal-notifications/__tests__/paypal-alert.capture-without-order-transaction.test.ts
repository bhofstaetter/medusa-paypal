import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alert = {
  kind: 'capture-without-order-transaction',
  reference: 'payses_1',
  ids: { session_id: 'payses_1', capture_id: 'CAP1', payment_id: 'pay_1' },
  amount: { currency_code: 'EUR', value: '10.50' },
};

describe('paypalAlertNotificationsOf for a capture without order transaction', () => {
  it('mails a capture without order transaction with meaning, action, amount and capture id', () => {
    const mail = paypalAlertNotificationsOf(alert, 'ops@example.com', 'de')[1];
    const text = String(mail?.data?.['text']);

    expect(text).toContain('Medusa hat den Einzug an der Zahlung verbucht, aber nicht an der Bestellung');
    expect(text).toContain('Bezahlt auf 0');
    expect(text).toContain('Was tun: nicht erstatten, die Bestellung nicht stornieren');
    expect(text).toContain('Betrag: 10.50 EUR');
    expect(text).not.toContain('Offener Betrag');
    expect(text).toContain('capture_id: CAP1');
    expect(text).toContain('payment_id: pay_1');
    expect(text).toContain('POST /admin/payments/<payment_id>/capture ohne Betrag');
    expect(text).toContain('Medusa trägt den Einzug nach und löst payment.captured aus (Bestellbestätigung wie oben)');
  });
});
