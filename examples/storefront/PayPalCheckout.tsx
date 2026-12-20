import { PAYPAL_PAYMENT_MESSAGES_DE, PayPalPayment } from '@bhofstaetter/medusa-paypal/storefront';
import { useRouter } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';

import { completePayPalCheckout, startPayPalPayment } from './checkout';

type PayPalCheckoutProps = {
  clientId: string;
  currencyCode: string;
  onPaid: (orderId: string) => void;
  onRedirectAvailable: (available: boolean) => void;
};

const UNCONFIRMED_MESSAGE =
  'Wir konnten den Abschluss deiner Bestellung nicht bestätigen. Bitte bezahle nicht erneut. Falls dein PayPal-Konto belastet wurde, melde dich bei uns; wir prüfen die Zahlung.';

export const MESSAGES = {
  cartExpired: 'Dein Warenkorb ist abgelaufen oder wurde bereits bestellt.',
  paymentHeld:
    'PayPal hält für diesen Warenkorb bereits eine Zahlung. Bitte ändere den Warenkorb nicht und bezahle nicht erneut.',
  sessionReplaced: 'Die Zahlung wurde in einem anderen Fenster neu gestartet. Es wurde nichts abgebucht.',
  soldOut: 'Ein Artikel ist nicht mehr vorrätig. Bitte passe deinen Warenkorb an.',
  cartChanged:
    'Dein Warenkorb hat sich während der Zahlung geändert. Es wurde nichts abgebucht, bitte bestätige erneut.',
  paymentFailed: 'Die Zahlung wurde nicht abgeschlossen. Es wurde nichts abgebucht, bitte bestätige erneut.',
  paymentPending: UNCONFIRMED_MESSAGE,
};

export async function completeWithOneRetry(paypalOrderId: string, fundingSource: string | undefined) {
  try {
    return await completePayPalCheckout({ data: { paypalOrderId, fundingSource } });
  } catch {
    return completePayPalCheckout({ data: { paypalOrderId, fundingSource } });
  }
}

export function PayPalCheckout({ clientId, currencyCode, onPaid, onRedirectAvailable }: PayPalCheckoutProps) {
  const router = useRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const [stopMessage, setStopMessage] = useState<string | null>(null);
  const unavailable = useRef<'cartExpired' | 'paymentHeld' | { orderId: string }>('cartExpired');
  // PayPalPayment starts a new session whenever `start` changes, so `start` must not follow the callback's identity
  const redirectAvailable = useRef(onRedirectAvailable);
  useEffect(() => {
    redirectAvailable.current = onRedirectAvailable;
  }, [onRedirectAvailable]);
  const start = useCallback(async () => {
    const result = await startPayPalPayment();
    if (typeof result === 'object' && 'paypalOrderId' in result) {
      redirectAvailable.current(result.approveUrl !== undefined);
      return result;
    }
    unavailable.current = result;
    return null;
  }, []);

  function reportSessionUnavailable() {
    const reason = unavailable.current;
    if (typeof reason === 'object') onPaid(reason.orderId);
    else setStopMessage(MESSAGES[reason]);
  }

  if (stopMessage) return <p role="alert">{stopMessage}</p>;
  return (
    <>
      {notice && <p role="alert">{notice}</p>}
      <PayPalPayment
        onRestart={() => router.invalidate()}
        messages={PAYPAL_PAYMENT_MESSAGES_DE}
        clientId={clientId}
        currencyCode={currencyCode}
        start={start}
        onSessionUnavailable={reportSessionUnavailable}
        onError={({ restart }) => void restart()}
        onCompletionUnconfirmed={() => setStopMessage(UNCONFIRMED_MESSAGE)}
        onApprove={async ({ paypalOrderId, fundingSource, restart }) => {
          setNotice(null);
          const result = await completeWithOneRetry(paypalOrderId, fundingSource);
          if (typeof result === 'object') onPaid(result.orderId);
          else if (result === 'cartChanged' || result === 'paymentFailed') {
            setNotice(MESSAGES[result]);
            await restart();
          } else setStopMessage(MESSAGES[result]);
        }}
      />
    </>
  );
}
