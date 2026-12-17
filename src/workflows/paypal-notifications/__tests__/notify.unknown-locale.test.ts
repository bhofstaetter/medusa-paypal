import { describe, expect, it } from 'vitest';

import { setup } from '../_testing';
import { notifyPayPalAlert, notifyPaymentLinkCreated } from '../index';

const ALERT = { kind: 'capture-without-order', reference: 'payses_1', ids: { session_id: 'payses_1' } };

// Separate file: the one-time warning is module state per process, vitest isolates it only per test file
describe('an unknown SHOP_NOTIFICATION_LOCALE', () => {
  it('falls back to English and warns once per process, not per notification', async () => {
    const env = {
      SHOP_ALERT_EMAIL: 'ops@example.com',
      SHOP_NOTIFICATION_LOCALE: 'fr-FR',
      STOREFRONT_URL: 'https://shop.example',
    };
    const { container, sent, warnings } = setup({
      order: [{ display_id: 7, email: 'buyer@example.com', currency_code: 'eur', locale: null }],
      payment_collection: [{ amount: 25.5, metadata: { payment_link_token: 'secret-token' } }],
    });

    await notifyPayPalAlert(container, ALERT, env);
    await notifyPayPalAlert(container, { ...ALERT, reference: 'payses_2' }, env);
    await notifyPaymentLinkCreated(container, { order_id: 'order_1', payment_collection_id: 'paycol_1' }, env);

    expect({ subjects: sent.map(({ data }) => data?.['title'] ?? data?.['subject']), warnings }).toEqual({
      subjects: [
        'PayPal alert: capture-without-order',
        'PayPal alert: capture-without-order',
        'PayPal alert: capture-without-order',
        'PayPal alert: capture-without-order',
        'Payment for your order #7',
      ],
      warnings: ['[shop] SHOP_NOTIFICATION_LOCALE "fr-FR" is not supported (de, en), notifications go out in English'],
    });
  });
});
