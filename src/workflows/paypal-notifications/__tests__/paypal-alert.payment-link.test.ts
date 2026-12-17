import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const instructionOf = (kind: string) =>
  String(
    paypalAlertNotificationsOf(
      { kind, reference: 'payses_1', ids: {}, amount: { currency_code: 'EUR', value: '10.50' } },
      undefined,
      'de',
    )[0]?.data?.['description'],
  ).split('\n')[1];

describe('instruction for a payment link, where a cancel also refunds the main payment', () => {
  it('tells not to cancel the order when the authorization of a payment link is lost', () => {
    expect(instructionOf('authorization-lost-at-paypal-payment-link')).toBe(
      'Was tun: die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung. Im Admin an der Bestellung beim Zahlungslink „Link-Zahlung aufgeben“ wählen; der Server prüft vorher frisch bei PayPal, dass kein Geld mehr gehalten wird, storniert nur diese Zahlung und gibt die Bestellung wieder zur Bearbeitung frei. Danach einen neuen Zahlungslink erstellen. Fehlt der Knopf oder lehnt die Aktion ab (z. B. bei einem gescheiterten oder ausstehenden Einzug), die Zahlung in PayPal prüfen und dort klären; die Bestellung trotzdem nicht stornieren.',
    );
  });

  it('tells to capture an uncaptured payment link authorization and not to cancel the order', () => {
    expect(instructionOf('authorization-uncaptured-payment-link')).toBe(
      'Was tun: den Einzug im Admin auslösen; die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung. Scheitert der Einzug, weil die Autorisierung abgelaufen ist, im Admin an der Bestellung beim Zahlungslink „Link-Zahlung aufgeben“ wählen und danach einen neuen Zahlungslink erstellen.',
    );
  });

  it.each(['authorization-lost-at-paypal-payment-link', 'authorization-uncaptured-payment-link'])(
    'never advises cancelling the order for %s',
    (kind) => {
      expect(instructionOf(kind)).not.toContain('die Bestellung stornieren');
    },
  );

  it.each([
    [
      'authorization-lost-at-paypal',
      'Was tun: nicht versenden; die Bestellung stornieren und den Käufer neu bestellen lassen.',
    ],
    ['authorization-uncaptured', 'Was tun: den Einzug im Admin auslösen oder die Bestellung stornieren.'],
  ])('keeps the cancel advice of %s for a checkout order', (kind, instruction) => {
    expect(instructionOf(kind)).toBe(instruction);
  });
});

describe('refund advice names the open amount', () => {
  it('tells to refund only the open amount of a capture after cancel', () => {
    expect(instructionOf('capture-after-cancel')).toMatch(
      /^Was tun: den offenen Betrag des Einzugs in PayPal erstatten/,
    );
  });
});
