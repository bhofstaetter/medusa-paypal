const de = {
  'bhofstaetter-medusa-paypal.OrderPaymentLink': {
    abandoned: 'Link-Zahlung aufgegeben, ein neuer Zahlungslink ist möglich, falls noch ein Betrag offen ist',
    abandonTitle: 'Link-Zahlung aufgeben?',
    abandonDescription:
      'Die Zahlung über {{amount}} wird storniert, weil PayPal die Autorisierung nicht mehr hält. Die Bestellung ist danach wieder bearbeitbar, und du kannst einen neuen Zahlungslink erstellen, falls noch ein Betrag offen ist. Der bisherige Link wird ungültig. Es wird kein Geld eingezogen oder erstattet, die bezahlte Hauptzahlung bleibt unberührt. Der Server prüft vorher bei PayPal noch einmal und lehnt ab, wenn PayPal noch Geld hält.',
    abandon: 'Link-Zahlung aufgeben',
    cancel: 'Abbrechen',
    copied: 'Zahlungslink kopiert',
    createdCopyBelow: 'Zahlungslink erstellt, bitte unten kopieren',
    createFailed: 'Zahlungslink konnte nicht erstellt werden',
    loadFailed: 'Offene Zahlungen konnten nicht geladen werden. Bitte lade die Seite neu.',
    stuckTitle: 'Zahlung per Link hängt',
    stuckHint:
      'Die Zahlung gilt in Medusa als autorisiert, PayPal hält die Autorisierung aber nicht mehr. Die Bestellung ist deshalb für Änderungen gesperrt.',
    openTitle: 'Offene Zahlung',
    openHint:
      'Der Link geht beim Erstellen per E-Mail an die Bestelladresse, sofern ein E-Mail-Provider eingerichtet ist.',
    create: 'Zahlungslink erstellen und kopieren',
  },
  'bhofstaetter-medusa-paypal.OrderPaypalFees': {
    loadFailed: 'PayPal-Gebühren konnten nicht geladen werden. Bitte lade die Seite neu.',
    title: 'PayPal-Gebühren',
    gross: 'Brutto',
    fee: 'PayPal-Gebühr',
    net: 'Netto',
    refundedFee: 'Erstattete Gebühr ({{refundId}})',
    fundingSource: 'Bezahlt mit',
  },
  'bhofstaetter-medusa-paypal.PayPalStatus': {
    title: 'PayPal-Status',
    loadFailed: 'Der PayPal-Status konnte nicht geladen werden. Bitte lade die Seite neu.',
    environment: 'Umgebung',
    credentials: 'Zugangsdaten',
    webhook: 'Webhook',
    transactionSearch: 'Transaction Search',
    lastReconciliation: 'Letzter Abgleich',
    ok: 'OK',
    failed: 'Fehler',
    unknown: 'Unbekannt',
    webhookUrl: 'URL: {{url}}',
    missingEvents: 'Fehlende Ereignisse: {{events}}',
    lastRunAt: 'Gestartet {{at}}',
    settings: 'Einstellungen',
    checkedAt: 'Geprüft {{at}}. Neu laden fragt PayPal erst nach 60 Sekunden wieder.',
  },
};

const en = {
  'bhofstaetter-medusa-paypal.OrderPaymentLink': {
    abandoned: 'Link payment abandoned; a new payment link is possible if an amount is still open',
    abandonTitle: 'Abandon link payment?',
    abandonDescription:
      'The payment of {{amount}} will be voided because PayPal no longer holds the authorization. The order becomes editable again, and you can create a new payment link if an amount is still open. The previous link stops working. No money is captured or refunded, and the paid main payment stays untouched. The server checks with PayPal once more first and refuses if PayPal still holds money.',
    abandon: 'Abandon link payment',
    cancel: 'Cancel',
    copied: 'Payment link copied',
    createdCopyBelow: 'Payment link created, please copy it below',
    createFailed: 'Payment link could not be created',
    loadFailed: 'Open payments could not be loaded. Please reload the page.',
    stuckTitle: 'Link payment is stuck',
    stuckHint:
      'Medusa considers the payment authorized, but PayPal no longer holds the authorization. The order is therefore locked for changes.',
    openTitle: 'Open payment',
    openHint: 'When created, the link is emailed to the order address if an email provider is set up.',
    create: 'Create and copy payment link',
  },
  'bhofstaetter-medusa-paypal.OrderPaypalFees': {
    loadFailed: 'PayPal fees could not be loaded. Please reload the page.',
    title: 'PayPal fees',
    gross: 'Gross',
    fee: 'PayPal fee',
    net: 'Net',
    refundedFee: 'Refunded fee ({{refundId}})',
    fundingSource: 'Paid with',
  },
  'bhofstaetter-medusa-paypal.PayPalStatus': {
    title: 'PayPal status',
    loadFailed: 'The PayPal status could not be loaded. Please reload the page.',
    environment: 'Environment',
    credentials: 'Credentials',
    webhook: 'Webhook',
    transactionSearch: 'Transaction Search',
    lastReconciliation: 'Last reconciliation',
    ok: 'OK',
    failed: 'Failed',
    unknown: 'Unknown',
    webhookUrl: 'URL: {{url}}',
    missingEvents: 'Missing events: {{events}}',
    lastRunAt: 'Started {{at}}',
    settings: 'Settings',
    checkedAt: 'Checked {{at}}. Reloading asks PayPal again only after 60 seconds.',
  },
} satisfies typeof de;

// Format of the plugin translations: language → namespace, taken over by the dashboard via deepMerge (https://docs.medusajs.com/learn/fundamentals/admin/translations)
export default { de, en };
