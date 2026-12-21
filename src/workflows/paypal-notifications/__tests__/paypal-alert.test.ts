import { describe, expect, it } from 'vitest';

import { alertGoesToMail, paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alertOf = (kind: string) => ({
  kind,
  reference: 'payses_1',
  ids: { session_id: 'payses_1', capture_id: 'CAP1', authorization_id: null, payment_id: undefined },
  amount: { currency_code: 'EUR', value: '10.50' },
});

const MAIL_KINDS = [
  'capture-without-order',
  'payment-pending-without-order',
  'payment-not-recorded',
  'canceled-order-not-refunded',
  'capture-after-cancel',
  'capture-missing-at-paypal',
  'capture-not-recorded',
  'capture-without-order-transaction',
  'refund-missing-at-paypal',
  'authorization-lost-at-paypal',
  'authorization-lost-at-paypal-payment-link',
  'authorization-without-session',
  'money-for-deleted-session',
  'void-failed',
  'canceled-order-authorization-open',
  'authorization-without-order',
  'PAYMENT.CAPTURE.REVERSED',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.CAPTURE.DECLINED',
  'PAYMENT.REFUND.FAILED',
  'CUSTOMER.DISPUTE.CREATED',
  'authorization-uncaptured',
  'authorization-uncaptured-payment-link',
  'authorization-expiring',
  'authorization-expiring-payment-link',
  'authorization-void-disabled',
  'transaction-search-not-permitted',
  'capture-without-session',
  'webhook-events-missing',
];
const FEED_ONLY_KINDS = [
  'refund-not-recorded',
  'approval-for-deleted-session',
  'CUSTOMER.DISPUTE.UPDATED',
  'CUSTOMER.DISPUTE.RESOLVED',
  'RISK.DISPUTE.CREATED',
];

describe('paypalAlertNotificationsOf', () => {
  it.each(MAIL_KINDS)('sends %s to the feed and to the alert address', (kind) => {
    const channels = paypalAlertNotificationsOf(alertOf(kind), 'ops@example.com', 'de').map(({ channel, to }) => [
      channel,
      to,
    ]);

    expect(channels).toEqual([
      ['feed', ''],
      ['email', 'ops@example.com'],
    ]);
  });

  it.each(FEED_ONLY_KINDS)('sends %s only to the feed', (kind) => {
    expect(paypalAlertNotificationsOf(alertOf(kind), 'ops@example.com', 'de').map(({ channel }) => channel)).toEqual([
      'feed',
    ]);
  });

  it('sends only to the feed without an alert address', () => {
    expect(
      paypalAlertNotificationsOf(alertOf('capture-without-order'), undefined, 'de').map(({ channel }) => channel),
    ).toEqual(['feed']);
  });

  it('keys each channel by kind and reference', () => {
    const keys = paypalAlertNotificationsOf(alertOf('capture-without-order'), 'ops@example.com', 'de').map(
      ({ idempotency_key }) => idempotency_key,
    );

    expect(keys).toEqual([
      'paypal-alert:capture-without-order:payses_1:feed',
      'paypal-alert:capture-without-order:payses_1:email',
    ]);
  });

  it.each(['refund-missing-at-paypal', 'canceled-order-not-refunded', 'refund-not-recorded', 'capture-after-cancel'])(
    'keys %s also by its open amount so a later case of the same session is announced again',
    (kind) => {
      const keyOf = (value: string) =>
        paypalAlertNotificationsOf({ ...alertOf(kind), amount: { currency_code: 'EUR', value } }, undefined, 'de')[0]
          ?.idempotency_key;

      expect([keyOf('10.50'), keyOf('13.50')]).toEqual([
        `paypal-alert:${kind}:payses_1:10.50:feed`,
        `paypal-alert:${kind}:payses_1:13.50:feed`,
      ]);
    },
  );

  it('keys an alert of an open-amount kind without amount without failing', () => {
    const { amount: _amount, ...withoutAmount } = alertOf('refund-not-recorded');

    const keys = paypalAlertNotificationsOf(withoutAmount, undefined, 'de').map(
      ({ idempotency_key }) => idempotency_key,
    );

    expect(keys).toEqual(['paypal-alert:refund-not-recorded:payses_1:undefined:feed']);
  });

  it('shows the feed entry as title and description the dashboard renders', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('capture-without-order'), undefined, 'de');

    expect({ template: feed?.template, data: feed?.data }).toEqual({
      template: 'admin-ui',
      data: {
        title: 'PayPal-Alarm: capture-without-order',
        description: [
          'PayPal hat Geld eingezogen, aber es gibt keine Bestellung dazu.',
          'Was tun: in PayPal den Webhook PAYMENT.CAPTURE.COMPLETED zu dieser Zahlung erneut senden; entsteht danach keine Bestellung, den Einzug in PayPal erstatten und den Käufer informieren.',
          '',
          'Ereignis: capture-without-order',
          'Referenz: payses_1',
          'Betrag: 10.50 EUR',
          'session_id: payses_1',
          'capture_id: CAP1',
        ].join('\n'),
      },
    });
  });

  it('tells what to do about money held for a deleted session instead of the generic text', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('money-for-deleted-session'), undefined, 'de');

    expect(feed?.data?.['description']).toEqual(
      expect.stringContaining('Zahlungssitzung, die in Medusa gelöscht ist; es gibt keine Bestellung.'),
    );
  });

  it('tells that an approval for a deleted session holds no money and needs nothing done', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('approval-for-deleted-session'), undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n').slice(0, 2)).toEqual([
      'Ein Käufer hat eine PayPal-Zahlung zu einer Zahlungssitzung freigegeben, die in Medusa gelöscht ist (z. B. in einem älteren Fenster der Kasse); es ist kein Geld geflossen, PayPal lässt die Freigabe verfallen.',
      'Was tun: nichts, solange der Käufer sich nicht meldet; meldet er sich, ihm sagen, dass nichts abgebucht wurde, und ihn neu bestellen lassen.',
    ]);
  });

  it('gives the mail subject and text for the alert', () => {
    const mail = paypalAlertNotificationsOf(alertOf('capture-without-order'), 'ops@example.com', 'de')[1];

    const text: unknown = expect.stringContaining('Referenz: payses_1');
    expect({ template: mail?.template, subject: mail?.data?.['subject'], text: mail?.data?.['text'] }).toEqual({
      template: 'paypal-alert',
      subject: 'PayPal-Alarm: capture-without-order',
      text,
    });
  });

  it('mails a voided authorization without an order with the ids that find the buyer in PayPal', () => {
    const alert = {
      kind: 'authorization-without-order',
      reference: 'payses_1',
      ids: {
        session_id: 'payses_1',
        paypal_order_id: 'ORDER1',
        authorization_id: 'AUTH1',
        capture_id: null,
        payment_id: null,
        order_id: null,
      },
    };

    const mail = paypalAlertNotificationsOf(alert, 'ops@example.com', 'de')[1];

    expect({ key: mail?.idempotency_key, data: mail?.data }).toEqual({
      key: 'paypal-alert:authorization-without-order:payses_1:email',
      data: {
        subject: 'PayPal-Alarm: authorization-without-order',
        text: [
          'Der Käufer hat die PayPal-Zahlung freigegeben, die Bestellung ist aber nicht entstanden; der Abgleich hat die Autorisierung storniert, es ist kein Geld geflossen.',
          'Was tun: es ist nichts zu erstatten. Den Käufer kontaktieren und neu bestellen lassen; seine E-Mail und den Betrag zeigt PayPal an der Transaktion zur authorization_id unten.',
          '',
          'Ereignis: authorization-without-order',
          'Referenz: payses_1',
          'session_id: payses_1',
          'paypal_order_id: ORDER1',
          'authorization_id: AUTH1',
        ].join('\n'),
        locale: 'de',
        kind: 'authorization-without-order',
        reference: 'payses_1',
        ids: alert.ids,
        amount: null,
      },
    });
  });

  it('names an unknown webhook event generically and leaves out a missing amount', () => {
    const [feed] = paypalAlertNotificationsOf(
      { kind: 'CUSTOMER.DISPUTE.UPDATED', reference: 'DISPUTE1', ids: { resource_id: 'DISPUTE1' } },
      undefined,
      'de',
    );

    expect(feed?.data?.['description']).toBe(
      [
        'PayPal meldet ein Ereignis; Details im PayPal-Dashboard prüfen.',
        '',
        'Ereignis: CUSTOMER.DISPUTE.UPDATED',
        'Referenz: DISPUTE1',
        'resource_id: DISPUTE1',
      ].join('\n'),
    );
  });

  it.each(['refund-missing-at-paypal', 'canceled-order-not-refunded', 'refund-not-recorded', 'capture-after-cancel'])(
    'labels the amount of %s as the open amount',
    (kind) => {
      const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

      expect(feed?.data?.['description']).toContain('\nOffener Betrag: 10.50 EUR\n');
    },
  );

  it('shows an amount without currency', () => {
    const [feed] = paypalAlertNotificationsOf({ ...alertOf('x'), amount: { value: '3.00' } }, undefined, 'de');

    expect(feed?.data?.['description']).toContain('Betrag: 3.00\n');
  });
});

describe('meaning of an alert', () => {
  it.each([
    ['capture-without-order', 'PayPal hat Geld eingezogen, aber es gibt keine Bestellung dazu.'],
    [
      'CUSTOMER.DISPUTE.CREATED',
      'Ein Käufer hat bei PayPal einen Streitfall eröffnet; PayPal kann das Geld bis zur Klärung einbehalten.',
    ],
    [
      'payment-pending-without-order',
      'PayPal prüft die Zahlung noch (PENDING), eine Bestellung gibt es dazu noch nicht.',
    ],
    ['PAYMENT.CAPTURE.PENDING', 'PayPal prüft einen Einzug noch (PENDING); das Geld ist noch nicht beim Shop.'],
    ['payment-not-recorded', 'PayPal hält Geld zu einer Bestellung, Medusa hat die Zahlung nicht verbucht.'],
    ['canceled-order-not-refunded', 'Die Bestellung ist storniert, die PayPal-Zahlung wurde aber nicht erstattet.'],
    ['capture-after-cancel', 'PayPal hat Geld eingezogen, obwohl die Zahlung in Medusa storniert ist.'],
    ['capture-missing-at-paypal', 'Medusa führt die Zahlung als eingezogen, bei PayPal gibt es keinen Einzug.'],
    ['capture-not-recorded', 'PayPal hat Geld eingezogen, Medusa hat den Einzug nicht verbucht.'],
    ['refund-missing-at-paypal', 'Medusa führt eine Erstattung, die bei PayPal fehlt.'],
    [
      'authorization-lost-at-paypal',
      'Die Autorisierung ist bei PayPal storniert oder abgelehnt (VOIDED bzw. DENIED), Medusa führt sie als offen.',
    ],
    [
      'authorization-lost-at-paypal-payment-link',
      'Die Autorisierung einer Nachforderung per Zahlungslink ist bei PayPal storniert oder abgelehnt (VOIDED bzw. DENIED), Medusa führt sie als offen: Der offene Betrag ist nicht bezahlt, die Reservierung bei PayPal ist erloschen.',
    ],
    [
      'authorization-without-session',
      'PayPal hält eine Autorisierung (CREATED), deren Zahlungssitzung die Datenbank dieses Shops nicht kennt. Sie kann zu einem anderen Shop oder einer anderen App auf demselben PayPal-Konto gehören, darum storniert der Abgleich sie nicht; das Geld des Käufers bleibt reserviert, bis sie storniert wird oder nach 29 Tagen verfällt.',
    ],
    [
      'authorization-without-order',
      'Der Käufer hat die PayPal-Zahlung freigegeben, die Bestellung ist aber nicht entstanden; der Abgleich hat die Autorisierung storniert, es ist kein Geld geflossen.',
    ],
    [
      'authorization-uncaptured',
      'Die Autorisierung ist noch nicht eingezogen; die 3-Tage-Frist von PayPal läuft bald ab.',
    ],
    [
      'authorization-uncaptured-payment-link',
      'Die Autorisierung einer Nachforderung per Zahlungslink ist noch nicht eingezogen; die 3-Tage-Frist von PayPal läuft bald ab.',
    ],
    ['refund-not-recorded', 'Eine Erstattung bei PayPal konnte nicht vollständig in Medusa verbucht werden.'],
    [
      'PAYMENT.CAPTURE.REVERSED',
      'PayPal hat einen Einzug rückgängig gemacht (Rückbuchung); das Geld ist nicht mehr beim Shop.',
    ],
    ['PAYMENT.CAPTURE.DENIED', 'PayPal hat den Einzug verweigert; es wurde kein Geld eingezogen.'],
    ['PAYMENT.CAPTURE.DECLINED', 'Der Einzug wurde abgelehnt; es wurde kein Geld eingezogen.'],
    [
      'PAYMENT.REFUND.FAILED',
      'Eine Erstattung ist bei PayPal fehlgeschlagen; der Käufer hat sein Geld nicht erhalten.',
    ],
  ])('describes %s', (kind, meaning) => {
    const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n')[0]).toBe(meaning);
  });
});

describe('instruction of an alert', () => {
  it.each([...MAIL_KINDS, 'refund-not-recorded'])('tells what to do about %s', (kind) => {
    const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n')[1]).toMatch(/^Was tun: /);
  });

  it.each([
    [
      'void-failed',
      /^Was tun: die Autorisierung \(authorization_id unten\) in PayPal stornieren \(Aktivität → Stornieren\), nicht einziehen/,
    ],
    [
      'canceled-order-authorization-open',
      /^Was tun: die Autorisierung \(authorization_id unten\), falls PayPal noch keinen Einzug dazu zeigt, in PayPal stornieren \(Aktivität → Stornieren\), nicht einziehen, auch nicht im Admin; zeigt PayPal schon einen Einzug, stattdessen diesen in PayPal erstatten\./,
    ],
  ])('tells to void the authorization in PayPal and not to capture it (%s)', (kind, advice) => {
    const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

    expect(String(feed?.data?.['description']).split('\n')[1]).toMatch(advice);
  });

  it('tells how to recognize a payment that still belongs to an open order before voiding', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('void-failed'), undefined, 'de');

    expect(feed?.data?.['description']).toContain(
      'Nur wenn die Zahlung (payment_id unten) im Admin an einer nicht stornierten Bestellung als autorisiert steht',
    );
  });

  it.each(['refund-missing-at-paypal', 'PAYMENT.REFUND.FAILED'])(
    'tells to look for a replacement refund in PayPal before refunding again (%s)',
    (kind) => {
      const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

      expect(feed?.data?.['description']).toMatch(
        /Was tun: zuerst in PayPal prüfen, ob es zum Einzug schon eine Ersatz-Erstattung gibt/,
      );
    },
  );

  it.each(['refund-missing-at-paypal', 'refund-not-recorded'])(
    'tells to compare the refunds in PayPal and Medusa before acting (%s)',
    (kind) => {
      const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

      expect(feed?.data?.['description']).toContain(
        'die Erstattungen zur capture_id in PayPal mit den in Medusa gebuchten vergleichen',
      );
    },
  );

  it('tells to refund again in PayPal only a failed refund the order in Medusa lists', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('PAYMENT.REFUND.FAILED'), undefined, 'de');

    expect(feed?.data?.['description']).toContain('nur wenn die Erstattung in der Bestellung in Medusa steht');
  });

  it('tells what to do about a capture after cancel that is still pending', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('capture-after-cancel'), undefined, 'de');

    expect(feed?.data?.['description']).toContain('ist er noch PENDING');
  });

  it.each(['payment-pending-without-order', 'PAYMENT.CAPTURE.PENDING'])(
    'tells not to refund a payment PayPal still checks (%s)',
    (kind) => {
      const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

      expect(feed?.data?.['description']).toContain('Was tun: nicht erstatten;');
    },
  );
});

describe('instruction after a lost or refused payment', () => {
  it('tells to cancel the order and let the buyer order again when the authorization is lost', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('authorization-lost-at-paypal'), undefined, 'de');

    expect(feed?.data?.['description']).toContain(
      'Was tun: nicht versenden; die Bestellung stornieren und den Käufer neu bestellen lassen.',
    );
  });

  it.each(['PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.DECLINED'])(
    'tells to pay again only without an order and to order again with one (%s)',
    (kind) => {
      const [feed] = paypalAlertNotificationsOf(alertOf(kind), undefined, 'de');

      expect(feed?.data?.['description']).toContain(
        'Was tun: nicht versenden. Ohne Bestellung zur Zahlung den Käufer neu zahlen lassen. Bei einem Zahlungslink (Nachforderung, eigene Payment Collection an der Bestellung) die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung; den Käufer über den Link neu zahlen lassen, solange die Nachforderung offen ist, sonst den offenen Betrag direkt mit ihm klären. Bei einer Bestellung aus dem Checkout die Bestellung stornieren und den Käufer neu bestellen lassen.',
      );
    },
  );
});

describe('instruction to resend the webhook', () => {
  it('tells not to refund a payment of an existing order but to resend its webhook', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('payment-not-recorded'), undefined, 'de');

    expect(feed?.data?.['description']).toMatch(/Was tun: nicht erstatten.*Webhook .* erneut senden/);
  });
});

const descriptionOf = (kind: string) =>
  String(paypalAlertNotificationsOf(alertOf(kind), undefined, 'de')[0]?.data?.['description']);

describe('instruction for a payment PayPal still checks', () => {
  it.each(['payment-pending-without-order', 'PAYMENT.CAPTURE.PENDING'])(
    'does not promise that Medusa books %s on its own once PayPal completes it',
    (kind) => {
      expect(descriptionOf(kind)).not.toContain('automatisch');
    },
  );

  it('tells to resend the completed webhook when a pending capture completes without an order', () => {
    expect(descriptionOf('payment-pending-without-order')).toContain(
      'Wird ein Einzug abgeschlossen und fehlt die Bestellung, den Webhook PAYMENT.CAPTURE.COMPLETED erneut senden;',
    );
  });

  it('names when the reconciliation reports a completed capture without an order, at any age of the payment', () => {
    expect(descriptionOf('payment-pending-without-order')).toContain(
      'sonst meldet der Abgleich das innerhalb weniger Stunden als capture-without-order.',
    );
  });

  it('tells that the reconciliation voids a pending authorization completing without an order within hours', () => {
    expect(descriptionOf('payment-pending-without-order')).toContain(
      'Wird eine Autorisierung CREATED und fehlt die Bestellung, storniert der Abgleich sie innerhalb weniger Stunden (mit PAYPAL_RECONCILIATION_AUTO_VOID=false meldet er stattdessen authorization-void-disabled); den Käufer neu bestellen lassen.',
    );
  });

  it('tells how to enable Transaction Search when PayPal refuses it', () => {
    expect(descriptionOf('transaction-search-not-permitted')).toContain(
      'im PayPal Developer Dashboard die REST-App öffnen, deren Client-ID der Shop verwendet, bei ihren Funktionen "Transaction Search" aktivieren und speichern.',
    );
  });

  it('does not claim the buyer gave up when the reconciliation voids an authorization without an order', () => {
    expect(descriptionOf('authorization-without-order')).not.toContain('nicht abgeschlossen');
  });

  it('tells to contact the buyer and let them order again whenever the reconciliation voids an authorization without an order', () => {
    expect(descriptionOf('authorization-without-order')).toContain(
      'Was tun: es ist nichts zu erstatten. Den Käufer kontaktieren und neu bestellen lassen;',
    );
  });

  it('tells to resend the completed webhook or to capture in the admin when a pending capture stays unbooked', () => {
    expect(descriptionOf('PAYMENT.CAPTURE.PENDING')).toContain(
      'Schließt PayPal den Einzug ab, ohne dass Medusa ihn verbucht, den Webhook PAYMENT.CAPTURE.COMPLETED zu dieser Zahlung erneut senden oder, bei vorhandener Bestellung, den Einzug im Admin auslösen.',
    );
  });
});

describe('alertGoesToMail', () => {
  it.each([...MAIL_KINDS.map((kind) => [kind, true]), ...FEED_ONLY_KINDS.map((kind) => [kind, false])])(
    'decides %s: %s',
    (kind, mail) => {
      expect(alertGoesToMail(String(kind))).toBe(mail);
    },
  );
});
