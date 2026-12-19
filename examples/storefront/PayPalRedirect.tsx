import { useEffect, useState } from 'react';

import { startPayPalPayment } from './checkout';
import { MESSAGES } from './PayPalCheckout';

export function PayPalRedirect({ onPaid }: { onPaid: (orderId: string) => void }) {
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // Back from PayPal can show this page from the browser's cache: the button disabled, the buttons on a replaced order
  useEffect(() => {
    const reloadCached = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', reloadCached);
    return () => window.removeEventListener('pageshow', reloadCached);
  }, []);

  async function redirect() {
    setStarting(true);
    setMessage(null);
    try {
      const result = await startPayPalPayment();
      if (typeof result === 'string') setMessage(MESSAGES[result]);
      else if ('orderId' in result) onPaid(result.orderId);
      else if (result.approveUrl) {
        window.location.assign(result.approveUrl);
        return;
      } else setMessage('Die Weiterleitung zu PayPal ist nicht eingerichtet.');
    } catch {
      setMessage('PayPal konnte nicht gestartet werden. Bitte versuche es erneut.');
    }
    setStarting(false);
  }

  return (
    <>
      {message && <p role="alert">{message}</p>}
      <button type="button" disabled={starting} onClick={() => void redirect()}>
        Weiter zu PayPal
      </button>
    </>
  );
}
