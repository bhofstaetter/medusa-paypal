import { describe, expect, it } from 'vitest';

import { setup } from '../_testing';
import { notifyPayPalAlert, notifyPaymentLinkCreated } from '../index';

const ALERT = { kind: 'capture-without-order', reference: 'payses_1', ids: { session_id: 'payses_1' } };

describe('notifyPayPalAlert', () => {
  it('sends feed and mail for a money alert', async () => {
    const { container, sent, warnings } = setup();

    await notifyPayPalAlert(container, ALERT, { SHOP_ALERT_EMAIL: ' ops@example.com ' });

    expect({ channels: sent.map(({ channel, to }) => [channel, to]), warnings }).toEqual({
      channels: [
        ['feed', ''],
        ['email', 'ops@example.com'],
      ],
      warnings: [],
    });
  });

  it.each([{}, { SHOP_ALERT_EMAIL: '' }, { SHOP_ALERT_EMAIL: '  ' }])(
    'sends only to the feed and warns without SHOP_ALERT_EMAIL %j',
    async (env) => {
      const { container, sent, warnings } = setup();

      await notifyPayPalAlert(container, ALERT, env);

      expect({ channels: sent.map(({ channel }) => channel), warnings }).toEqual({
        channels: ['feed'],
        warnings: [
          '[shop] SHOP_ALERT_EMAIL is not set, PayPal alert capture-without-order payses_1 only goes to the feed',
        ],
      });
    },
  );

  it.each(['de', 'DE', ' de ', 'de_DE', 'de-AT', 'de-Latn-DE'])(
    'reads the language of SHOP_NOTIFICATION_LOCALE %j',
    async (SHOP_NOTIFICATION_LOCALE) => {
      const { container, sent, warnings } = setup();

      await notifyPayPalAlert(container, ALERT, { SHOP_ALERT_EMAIL: 'ops@example.com', SHOP_NOTIFICATION_LOCALE });

      expect({ titles: sent.map(({ data }) => data?.['title'] ?? data?.['subject']), warnings }).toEqual({
        titles: ['PayPal-Alarm: capture-without-order', 'PayPal-Alarm: capture-without-order'],
        warnings: [],
      });
    },
  );

  it.each([
    {},
    { SHOP_NOTIFICATION_LOCALE: '' },
    { SHOP_NOTIFICATION_LOCALE: '   ' },
    { SHOP_NOTIFICATION_LOCALE: ' EN ' },
    { SHOP_NOTIFICATION_LOCALE: 'en_GB' },
  ])('alerts in English without a warning for %j', async (env) => {
    const { container, sent, warnings } = setup();

    await notifyPayPalAlert(container, ALERT, { SHOP_ALERT_EMAIL: 'ops@example.com', ...env });

    expect({ titles: sent.map(({ data }) => data?.['title'] ?? data?.['subject']), warnings }).toEqual({
      titles: ['PayPal alert: capture-without-order', 'PayPal alert: capture-without-order'],
      warnings: [],
    });
  });

  it('does not warn for a feed-only alert without SHOP_ALERT_EMAIL', async () => {
    const { container, sent, warnings } = setup();

    await notifyPayPalAlert(container, { ...ALERT, kind: 'CUSTOMER.DISPUTE.UPDATED' }, {});

    expect({ channels: sent.map(({ channel }) => channel), warnings }).toEqual({ channels: ['feed'], warnings: [] });
  });

  describe('notifyPaymentLinkCreated', () => {
    const link = { order_id: 'order_1', payment_collection_id: 'paycol_1' };
    const rows = {
      order: [{ display_id: 7, email: 'buyer@example.com', currency_code: 'eur' }],
      payment_collection: [{ amount: 25.5, metadata: { payment_link_token: 'secret-token' } }],
    };

    it('mails the open amount with the link built from the stored token to the order email', async () => {
      const { container, sent } = setup(rows);

      await notifyPaymentLinkCreated(container, link, {
        STOREFRONT_URL: 'https://shop.example',
        SHOP_NOTIFICATION_LOCALE: 'de',
      });

      expect(sent).toEqual([
        {
          to: 'buyer@example.com',
          channel: 'email',
          template: 'payment-link',
          idempotency_key: 'payment-link:paycol_1:25.5',
          data: {
            subject: 'Zahlung für Ihre Bestellung #7',
            text: 'Für Ihre Bestellung #7 ist noch eine Zahlung offen.\n\nOffener Betrag: 25,50\u00a0€\n\nBitte bezahlen Sie hier:\nhttps://shop.example/pay/paycol_1#token=secret-token',
            locale: 'de',
            display_id: 7,
            amount: 25.5,
            currency_code: 'eur',
            url: 'https://shop.example/pay/paycol_1#token=secret-token',
          },
        },
      ]);
    });

    it('reads the display id, email, currency and locale of the order', async () => {
      const { container, queries } = setup(rows);

      await notifyPaymentLinkCreated(container, link, { STOREFRONT_URL: 'https://shop.example' });

      expect(queries[0]).toEqual({
        entity: 'order',
        fields: ['display_id', 'email', 'currency_code', 'locale'],
        filters: { id: 'order_1' },
      });
    });

    it.each([
      ['en-US', {}, 'Payment for your order #7', 'Open amount: €25.50'],
      ['fr-FR', { SHOP_NOTIFICATION_LOCALE: 'de' }, 'Zahlung für Ihre Bestellung #7', 'Offener Betrag: 25,50\u00a0€'],
      [null, {}, 'Payment for your order #7', 'Open amount: €25.50'],
      ['de-DE', { SHOP_NOTIFICATION_LOCALE: 'en' }, 'Zahlung für Ihre Bestellung #7', 'Offener Betrag: 25,50\u00a0€'],
    ])(
      'mails the order locale %s with %j in its language, else the shop language, else English',
      async (locale, env, subject, amount) => {
        const { container, sent } = setup({ ...rows, order: [{ ...rows.order[0], locale }] });

        await notifyPaymentLinkCreated(container, link, { STOREFRONT_URL: 'https://shop.example', ...env });

        const text: unknown = expect.stringContaining(amount);
        expect({ subject: sent[0]?.data?.['subject'], text: sent[0]?.data?.['text'] }).toEqual({ subject, text });
      },
    );

    it('keys the mail by collection and amount so an edited amount sends a new mail', async () => {
      const edited = { ...rows, payment_collection: [{ ...rows.payment_collection[0], amount: 40 }] };
      const first = setup(rows);
      const second = setup(edited);

      await notifyPaymentLinkCreated(first.container, link, { STOREFRONT_URL: 'https://shop.example' });
      await notifyPaymentLinkCreated(second.container, link, { STOREFRONT_URL: 'https://shop.example' });

      expect([first.sent, second.sent].map(([mail]) => mail?.idempotency_key)).toEqual([
        'payment-link:paycol_1:25.5',
        'payment-link:paycol_1:40',
      ]);
    });

    it('keys the mail the same in every language so a language change sends no second mail', async () => {
      const german = setup(rows);
      const english = setup(rows);

      await notifyPaymentLinkCreated(german.container, link, {
        STOREFRONT_URL: 'https://shop.example',
        SHOP_NOTIFICATION_LOCALE: 'de',
      });
      await notifyPaymentLinkCreated(english.container, link, { STOREFRONT_URL: 'https://shop.example' });

      expect([german.sent, english.sent].map(([mail]) => [mail?.data?.['locale'], mail?.idempotency_key])).toEqual([
        ['de', 'payment-link:paycol_1:25.5'],
        ['en', 'payment-link:paycol_1:25.5'],
      ]);
    });

    it('keeps the token out of the idempotency key and the log', async () => {
      const { container, sent, logs } = setup(rows);

      await notifyPaymentLinkCreated(container, link, { STOREFRONT_URL: 'https://shop.example' });

      expect(JSON.stringify({ keys: sent.map(({ idempotency_key }) => idempotency_key), logs })).not.toContain(
        'secret-token',
      );
    });

    it('logs nothing, and so no token, when the mail cannot be sent', async () => {
      const { container, sent, logs } = setup(
        rows,
        new Error('Could not find a notification provider for channel: email'),
      );

      await expect(
        notifyPaymentLinkCreated(container, link, { STOREFRONT_URL: 'https://shop.example' }),
      ).rejects.toThrow(/notification provider/);

      expect({ sent, logs }).toEqual({ sent: [], logs: [] });
    });

    it.each([[[]], [[{ display_id: 7, email: null }]]])('sends nothing for the order rows %j', async (order) => {
      const { container, sent } = setup({ ...rows, order });

      await notifyPaymentLinkCreated(container, link, { STOREFRONT_URL: 'https://shop.example' });

      expect(sent).toEqual([]);
    });

    it('fails loudly without a valid STOREFRONT_URL', async () => {
      const { container, sent } = setup(rows);

      await expect(notifyPaymentLinkCreated(container, link, {})).rejects.toThrow('STOREFRONT_URL');
      expect(sent).toEqual([]);
    });
  });
});
