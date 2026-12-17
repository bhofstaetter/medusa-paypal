type DisplayId = number | string | null;

const refusedCaptureAdvice =
  'Was tun: nicht versenden. Ohne Bestellung zur Zahlung den Käufer neu zahlen lassen. Bei einem Zahlungslink (Nachforderung, eigene Payment Collection an der Bestellung) die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung; den Käufer über den Link neu zahlen lassen, solange die Nachforderung offen ist, sonst den offenen Betrag direkt mit ihm klären. Bei einer Bestellung aus dem Checkout die Bestellung stornieren und den Käufer neu bestellen lassen.';

export const deMessages = {
  alertTitle: (kind: string) => `PayPal-Alarm: ${kind}`,
  fallbackMeaning: 'PayPal meldet ein Ereignis; Details im PayPal-Dashboard prüfen.',
  labels: { event: 'Ereignis', reference: 'Referenz', amount: 'Betrag', openAmount: 'Offener Betrag' },
  paymentLinkSubject: (displayId: DisplayId) => `Zahlung für Ihre Bestellung #${displayId}`,
  paymentLinkText: (displayId: DisplayId, amount: string, url: string) =>
    `Für Ihre Bestellung #${displayId} ist noch eine Zahlung offen.\n\nOffener Betrag: ${amount}\n\nBitte bezahlen Sie hier:\n${url}`,
  meanings: {
    'receiving-limit-exceeded': [
      'PayPal hat eine Zahlung abgelehnt, weil das Empfangslimit des PayPal-Kontos des Shops erreicht ist; weitere PayPal-Zahlungen scheitern ebenso, bis das Limit aufgehoben ist.',
      'Was tun: das Limit im PayPal-Konto aufheben (Mitteilungen und Verifizierung im PayPal-Konto prüfen); prüfen, ob die Bestellung trotzdem entstanden ist; sonst den Käufer kontaktieren.',
    ],
    'payment-link-declined': [
      'PayPal hat die Zahlung über einen Zahlungslink abgelehnt; es ist kein Geld geflossen, die Nachforderung bleibt offen.',
      'Was tun: die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung; der Käufer kann über denselben Link neu zahlen, sonst den Käufer kontaktieren.',
    ],
    'money-for-deleted-session': [
      'PayPal hält Geld zu einer Zahlungssitzung, die in Medusa gelöscht ist; es gibt keine Bestellung.',
      'Was tun: den Webhook erneut zu senden hilft nicht; den Einzug in PayPal erstatten bzw. die Autorisierung stornieren und den Käufer informieren.',
    ],
    'approval-for-deleted-session': [
      'Ein Käufer hat eine PayPal-Zahlung zu einer Zahlungssitzung freigegeben, die in Medusa gelöscht ist (z. B. in einem älteren Fenster der Kasse); es ist kein Geld geflossen, PayPal lässt die Freigabe verfallen.',
      'Was tun: nichts, solange der Käufer sich nicht meldet; meldet er sich, ihm sagen, dass nichts abgebucht wurde, und ihn neu bestellen lassen.',
    ],
    'capture-without-order': [
      'PayPal hat Geld eingezogen, aber es gibt keine Bestellung dazu.',
      'Was tun: in PayPal den Webhook PAYMENT.CAPTURE.COMPLETED zu dieser Zahlung erneut senden; entsteht danach keine Bestellung, den Einzug in PayPal erstatten und den Käufer informieren.',
    ],
    'payment-pending-without-order': [
      'PayPal prüft die Zahlung noch (PENDING), eine Bestellung gibt es dazu noch nicht.',
      'Was tun: nicht erstatten; den Grund im PayPal-Konto ansehen und die Zahlung dort gegebenenfalls annehmen. Wird ein Einzug abgeschlossen und fehlt die Bestellung, den Webhook PAYMENT.CAPTURE.COMPLETED erneut senden; sonst meldet der Abgleich das innerhalb weniger Stunden als capture-without-order. Wird eine Autorisierung CREATED und fehlt die Bestellung, storniert der Abgleich sie innerhalb weniger Stunden (mit PAYPAL_RECONCILIATION_AUTO_VOID=false meldet er stattdessen authorization-void-disabled); den Käufer neu bestellen lassen.',
    ],
    'payment-not-recorded': [
      'PayPal hält Geld zu einer Bestellung, Medusa hat die Zahlung nicht verbucht.',
      'Was tun: nicht erstatten, die Bestellung existiert; in PayPal den Webhook PAYMENT.CAPTURE.COMPLETED bzw. PAYMENT.AUTHORIZATION.CREATED zu dieser Zahlung erneut senden, dann verbucht Medusa sie.',
    ],
    'canceled-order-not-refunded': [
      'Die Bestellung ist storniert, die PayPal-Zahlung wurde aber nicht erstattet.',
      'Was tun: den offenen Betrag in PayPal erstatten; der Abgleich trägt die Erstattung danach in Medusa nach.',
    ],
    'capture-after-cancel': [
      'PayPal hat Geld eingezogen, obwohl die Zahlung in Medusa storniert ist.',
      'Was tun: den offenen Betrag des Einzugs in PayPal erstatten und den Käufer informieren; ist er noch PENDING, ihn in PayPal ablehnen, wo PayPal das anbietet, sonst den Abschluss abwarten und dann erstatten.',
    ],
    'capture-missing-at-paypal': [
      'Medusa führt die Zahlung als eingezogen, bei PayPal gibt es keinen Einzug.',
      'Was tun: die Transaktion in PayPal prüfen und nicht versenden, solange dort kein abgeschlossener Einzug steht.',
    ],
    'capture-not-recorded': [
      'PayPal hat Geld eingezogen, Medusa hat den Einzug nicht verbucht.',
      'Was tun: den Einzug im Admin auslösen; Medusa verbucht dabei den vorhandenen PayPal-Einzug, PayPal zieht nicht erneut ein.',
    ],
    'capture-without-order-transaction': [
      'PayPal hat Geld eingezogen und Medusa hat den Einzug an der Zahlung verbucht, aber nicht an der Bestellung: Die Bestellung führt den eingezogenen Betrag als offen; bei einer Bestellung aus dem Checkout steht Bezahlt auf 0 und die Bestellbestätigung fehlt. Das passiert, wenn das Backend beim Bestellabschluss abstürzt oder ein Zahlungslink vor dem Abschluss gebucht wurde und danach der Webhook PAYMENT.CAPTURE.COMPLETED nicht ankam.',
      'Was tun: nicht erstatten, die Bestellung nicht stornieren und keinen neuen Zahlungslink erstellen; das Geld ist beim Shop. Zuerst im Admin prüfen, ob die Bestellung inzwischen als bezahlt steht (PayPal wiederholt Webhooks bis zu 3 Tage), dann ist nichts zu tun. Sonst in PayPal den Webhook PAYMENT.CAPTURE.COMPLETED zur capture_id unten erneut senden; Medusa trägt den Einzug dann an der Bestellung nach und löst payment.captured aus; eine Bestellbestätigung geht nur hinaus, wenn das Backend auf dieses Event eine Mail verschickt (bei einem Zahlungslink keine Mail). Geht das nicht, den Einzug der Zahlung (payment_id unten) über die Admin-API mit POST /admin/payments/<payment_id>/capture ohne Betrag auslösen; PayPal zieht dabei nicht erneut ein, Medusa trägt den Einzug nach und löst payment.captured aus (Bestellbestätigung wie oben). Steht die Bestellung danach weiter als offen, die Webhook-Konfiguration in PayPal prüfen.',
    ],
    'refund-missing-at-paypal': [
      'Medusa führt eine Erstattung, die bei PayPal fehlt.',
      'Was tun: zuerst in PayPal prüfen, ob es zum Einzug schon eine Ersatz-Erstattung gibt (derselbe Ausfall kann auch als PAYMENT.REFUND.FAILED gemeldet sein), und die Erstattungen zur capture_id in PayPal mit den in Medusa gebuchten vergleichen. Nur was danach in PayPal fehlt, dort erstatten, nicht im Admin: Medusa hat die Erstattung schon gebucht.',
    ],
    'authorization-lost-at-paypal': [
      'Die Autorisierung ist bei PayPal storniert oder abgelehnt (VOIDED bzw. DENIED), Medusa führt sie als offen.',
      'Was tun: nicht versenden; die Bestellung stornieren und den Käufer neu bestellen lassen.',
    ],
    'authorization-lost-at-paypal-payment-link': [
      'Die Autorisierung einer Nachforderung per Zahlungslink ist bei PayPal storniert oder abgelehnt (VOIDED bzw. DENIED), Medusa führt sie als offen: Der offene Betrag ist nicht bezahlt, die Reservierung bei PayPal ist erloschen.',
      'Was tun: die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung. Im Admin an der Bestellung beim Zahlungslink „Link-Zahlung aufgeben“ wählen; der Server prüft vorher frisch bei PayPal, dass kein Geld mehr gehalten wird, storniert nur diese Zahlung und gibt die Bestellung wieder zur Bearbeitung frei. Danach einen neuen Zahlungslink erstellen. Fehlt der Knopf oder lehnt die Aktion ab (z. B. bei einem gescheiterten oder ausstehenden Einzug), die Zahlung in PayPal prüfen und dort klären; die Bestellung trotzdem nicht stornieren.',
    ],
    'authorization-without-session': [
      'PayPal hält eine Autorisierung (CREATED), deren Zahlungssitzung die Datenbank dieses Shops nicht kennt. Sie kann zu einem anderen Shop oder einer anderen App auf demselben PayPal-Konto gehören, darum storniert der Abgleich sie nicht; das Geld des Käufers bleibt reserviert, bis sie storniert wird oder nach 29 Tagen verfällt.',
      'Was tun: prüfen, ob ein anderer Shop, eine andere App oder ein Testaufbau dasselbe PayPal-Konto nutzt und sie dort hingehört (custom_field unten). Gehört sie nirgends hin, in PayPal stornieren (Aktivität → Stornieren) und den Käufer bei Bedarf neu bestellen lassen.',
    ],
    'void-failed': [
      'Medusa wollte eine PayPal-Autorisierung stornieren (Bestellung storniert oder Bestellabschluss abgebrochen), PayPal hat das Stornieren nicht bestätigt; das Geld des Käufers bleibt reserviert. Bei einer stornierten Bestellung versucht der Abgleich es nach 1 Stunde selbst erneut, wenn der Fall eindeutig ist und PAYPAL_RECONCILIATION_AUTO_VOID nicht auf false steht, sonst meldet er ihn als canceled-order-authorization-open.',
      'Was tun: die Autorisierung (authorization_id unten) in PayPal stornieren (Aktivität → Stornieren), nicht einziehen; steht sie dort schon auf storniert, ist nichts zu tun. Nur wenn die Zahlung (payment_id unten) im Admin an einer nicht stornierten Bestellung als autorisiert steht (nachgeholter Bestellabschluss oder Zahlungslink), nichts stornieren. Die Bestellung findet die Suche der Bestellliste im Admin über die E-Mail des Käufers aus der PayPal-Transaktion, sonst über Datum und Betrag; an der Bestellung zeigt der Bereich Zahlung die letzten 7 Zeichen der payment_id, die ganze beim Darüberfahren.',
    ],
    'canceled-order-authorization-open': [
      'Die Bestellung ist storniert, die PayPal-Autorisierung aber nicht; das Geld des Käufers bleibt reserviert, Medusa führt die Zahlung weiter als nicht storniert. Der Abgleich hat die Autorisierung nicht selbst freigegeben (der Fall war nicht eindeutig, oder der automatische Storno ist mit PAYPAL_RECONCILIATION_AUTO_VOID=false abgeschaltet).',
      'Was tun: die Autorisierung (authorization_id unten), falls PayPal noch keinen Einzug dazu zeigt, in PayPal stornieren (Aktivität → Stornieren), nicht einziehen, auch nicht im Admin; zeigt PayPal schon einen Einzug, stattdessen diesen in PayPal erstatten. Danach meldet der Abgleich den Fall nicht mehr.',
    ],
    'authorization-without-order': [
      'Der Käufer hat die PayPal-Zahlung freigegeben, die Bestellung ist aber nicht entstanden; der Abgleich hat die Autorisierung storniert, es ist kein Geld geflossen.',
      'Was tun: es ist nichts zu erstatten. Den Käufer kontaktieren und neu bestellen lassen; seine E-Mail und den Betrag zeigt PayPal an der Transaktion zur authorization_id unten.',
    ],
    'authorization-uncaptured': [
      'Die Autorisierung ist noch nicht eingezogen; die 3-Tage-Frist von PayPal läuft bald ab.',
      'Was tun: den Einzug im Admin auslösen oder die Bestellung stornieren.',
    ],
    'authorization-uncaptured-payment-link': [
      'Die Autorisierung einer Nachforderung per Zahlungslink ist noch nicht eingezogen; die 3-Tage-Frist von PayPal läuft bald ab.',
      'Was tun: den Einzug im Admin auslösen; die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung. Scheitert der Einzug, weil die Autorisierung abgelaufen ist, im Admin an der Bestellung beim Zahlungslink „Link-Zahlung aufgeben“ wählen und danach einen neuen Zahlungslink erstellen.',
    ],
    'transaction-search-not-permitted': [
      'PayPal verweigert der REST-App des Shops die Transaktionssuche (Transaction Search). Der Abgleich braucht sie: ohne sie findet er Änderungen bei PayPal, deren Webhook verloren geht, etwa Erstattungen, Stornos und Einzüge direkt in PayPal, erst bei seiner wöchentlichen Prüfung.',
      'Was tun: im PayPal Developer Dashboard die REST-App öffnen, deren Client-ID der Shop verwendet, bei ihren Funktionen "Transaction Search" aktivieren und speichern. PayPal kann einige Stunden brauchen, bis es wirkt. Dieser Alarm kommt jeden Tag wieder, bis der Abgleich die Transaktionssuche nutzen kann.',
    ],
    'capture-without-session': [
      'PayPal hat Geld eingezogen (oder prüft es noch, PENDING) für eine Zahlungssitzung, die die Datenbank dieses Shops nicht kennt. Es kann zu einem anderen Shop oder einer anderen App auf demselben PayPal-Konto gehören, darum ändert der Abgleich nichts.',
      'Was tun: prüfen, ob ein anderer Shop, eine andere App oder ein Testaufbau dasselbe PayPal-Konto nutzt und dort eine Bestellung dazu hat (custom_field unten). Gehört es nirgends hin, den Käufer in PayPal suchen und die Zahlung dort erstatten oder die Bestellung von Hand anlegen.',
    ],
    'webhook-events-missing': [
      'Der PayPal-Webhook des Shops sendet nicht alle Ereignisse, die das Plugin braucht (missing unten). Änderungen bei PayPal wie Erstattungen oder Stornos direkt in PayPal kommen dann erst über den stündlichen Abgleich an, Stunden später.',
      'Was tun: im PayPal Developer Dashboard die REST-App öffnen, deren Client-ID der Shop verwendet, ihren Webhook bearbeiten und die fehlenden Ereignisse anhaken. Dieser Alarm kommt jeden Tag wieder, bis sie ergänzt sind.',
    ],
    'authorization-void-disabled': [
      'Eine PayPal-Autorisierung besteht, zu ihr gibt es keine Bestellung. Der automatische Storno ist mit PAYPAL_RECONCILIATION_AUTO_VOID=false abgeschaltet, der Abgleich hat nichts storniert; das Geld des Käufers bleibt reserviert.',
      'Was tun: selbst entscheiden. Fehlt die Bestellung z. B. nach einer Datenbank-Wiederherstellung, die Bestellung neu anlegen oder den Käufer kontaktieren und die Autorisierung (authorization_id unten) bis zum Verfall nach 29 Tagen einziehen; ist sie nicht mehr gewollt, in PayPal stornieren (Aktivität → Stornieren). Nach dem Entfernen der Variable storniert der Abgleich solche Autorisierungen wieder selbst.',
    ],
    'authorization-expiring': [
      'Die Autorisierung ist noch nicht eingezogen und verfällt in weniger als 24 Stunden endgültig; danach ist das Geld nicht mehr einziehbar und der Käufer muss neu zahlen.',
      'Was tun: letzte Chance, den Einzug jetzt im Admin auslösen; ist die Bestellung nicht mehr gewollt, stornieren.',
    ],
    'authorization-expiring-payment-link': [
      'Die Autorisierung einer Nachforderung per Zahlungslink ist noch nicht eingezogen und verfällt in weniger als 24 Stunden endgültig; danach ist das Geld nicht mehr einziehbar und der Käufer muss über einen neuen Zahlungslink neu zahlen.',
      'Was tun: letzte Chance, den Einzug jetzt im Admin auslösen; die Bestellung nicht stornieren, das erstattet auch die bezahlte Hauptzahlung. Scheitert der Einzug, weil die Autorisierung abgelaufen ist, im Admin an der Bestellung beim Zahlungslink „Link-Zahlung aufgeben“ wählen und danach einen neuen Zahlungslink erstellen.',
    ],
    'refund-not-recorded': [
      'Eine Erstattung bei PayPal konnte nicht vollständig in Medusa verbucht werden.',
      'Was tun: nicht im Admin erstatten, das zahlt erneut über PayPal aus; die Erstattungen zur capture_id in PayPal mit den in Medusa gebuchten vergleichen. Nur wenn Medusa weniger erstattet führt als PayPal, die fehlende Erstattung über die Admin-API nachtragen: POST /admin/payments/<payment_id>/refund (payment_id unten) mit idempotency_key paypal-refund:<Erstattungs-Id> und als amount genau ihrem Betrag in der Hauptwährungseinheit (4.5 = 4,50 €); PayPal erstattet dabei nicht erneut. Lehnt Medusa das ab und nennt einen kleineren Betrag, der nicht durch bei PayPal gescheiterte Erstattungen gedeckt ist, genau diesen Betrag senden. Meldet Medusa, der Schlüssel existiere schon mit anderem Betrag, den Aufruf mit Zusatz wie paypal-refund:<Erstattungs-Id>:2 wiederholen.',
    ],
    'PAYMENT.CAPTURE.PENDING': [
      'PayPal prüft einen Einzug noch (PENDING); das Geld ist noch nicht beim Shop.',
      'Was tun: nicht erstatten; den Grund im PayPal-Konto ansehen und die Zahlung dort gegebenenfalls annehmen. Schließt PayPal den Einzug ab, ohne dass Medusa ihn verbucht, den Webhook PAYMENT.CAPTURE.COMPLETED zu dieser Zahlung erneut senden oder, bei vorhandener Bestellung, den Einzug im Admin auslösen.',
    ],
    'PAYMENT.CAPTURE.REVERSED': [
      'PayPal hat einen Einzug rückgängig gemacht (Rückbuchung); das Geld ist nicht mehr beim Shop.',
      'Was tun: nicht im Admin erstatten, das zahlt erneut aus; Versand stoppen, die Bestellung mit einer Notiz kennzeichnen und den Fall in PayPal führen.',
    ],
    'PAYMENT.CAPTURE.DENIED': [
      'PayPal hat den Einzug verweigert; es wurde kein Geld eingezogen.',
      refusedCaptureAdvice,
    ],
    'PAYMENT.CAPTURE.DECLINED': ['Der Einzug wurde abgelehnt; es wurde kein Geld eingezogen.', refusedCaptureAdvice],
    'CUSTOMER.DISPUTE.CREATED': [
      'Ein Käufer hat bei PayPal einen Streitfall eröffnet; PayPal kann das Geld bis zur Klärung einbehalten.',
      'Was tun: noch nicht Versandtes nicht versenden. Im PayPal-Konto fristgerecht auf den Fall antworten, sonst kann PayPal zugunsten des Käufers entscheiden, und den Versandnachweis hinterlegen. Die Bestellung bis zur Klärung weder stornieren (das erstattet) noch im Admin erstatten; den Fall in PayPal führen und die Bestellung mit einer Notiz kennzeichnen.',
    ],
    'PAYMENT.REFUND.FAILED': [
      'Eine Erstattung ist bei PayPal fehlgeschlagen; der Käufer hat sein Geld nicht erhalten.',
      'Was tun: zuerst in PayPal prüfen, ob es zum Einzug schon eine Ersatz-Erstattung gibt (derselbe Ausfall kann auch als refund-missing-at-paypal gemeldet sein). Wenn nicht, und nur wenn die Erstattung in der Bestellung in Medusa steht, sie in PayPal erneut auslösen, nicht im Admin: Medusa hat sie gebucht. Steht sie dort nicht, hat Medusa sie als gescheitert verworfen; bei Bedarf im Admin neu erstatten.',
    ],
  },
};

export type NotificationMessages = typeof deMessages;
