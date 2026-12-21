import { PayPalButtons, PayPalScriptProvider, usePayPalScriptReducer } from '@paypal/react-paypal-js/sdk-v5';
import { type ReactNode, type RefObject, useRef, useState } from 'react';

import {
  type OnRestart,
  type PayPalPaymentControls,
  type PayPalSession,
  type StartSession,
  usePayPalSession,
} from './use-paypal-session.js';

export type PayPalPaymentMessages = {
  completingPayment: string;
  loading: string;
  startFailed: string;
  retry: string;
  scriptFailed: string;
};

type PayPalPaymentProps = {
  clientId: string;
  currencyCode: string;
  start: StartSession;
  onSessionUnavailable: () => void;
  // fundingSource: the button the buyer clicked (paypal, card, sepa, ...), undefined if PayPal named none
  onApprove: (
    approval: PayPalPaymentControls & Pick<PayPalSession, 'paypalOrderId'> & { fundingSource: string | undefined },
  ) => Promise<void>;
  onCompletionUnconfirmed: () => void;
  onError: (controls: PayPalPaymentControls) => void;
  onCancel?: () => void;
  onRetryClick?: () => void;
  onRestart?: OnRestart;
  messages?: Partial<PayPalPaymentMessages>;
};

const ENGLISH_MESSAGES: PayPalPaymentMessages = {
  completingPayment: 'Completing payment …',
  loading: 'Loading PayPal …',
  startFailed: 'PayPal could not be started.',
  retry: 'Try again',
  scriptFailed: 'PayPal could not be loaded. Please check your connection, disable any ad blocker and reload the page.',
};

export const PAYPAL_PAYMENT_MESSAGES_DE: PayPalPaymentMessages = {
  completingPayment: 'Zahlung wird abgeschlossen …',
  loading: 'PayPal wird geladen …',
  startFailed: 'PayPal konnte nicht gestartet werden.',
  retry: 'Erneut versuchen',
  scriptFailed:
    'PayPal konnte nicht geladen werden. Bitte prüfe deine Verbindung, deaktiviere einen Werbeblocker und lade die Seite neu.',
};

function PayPalScriptGuard({ children, message }: { children: ReactNode; message: string }) {
  const [{ isRejected }] = usePayPalScriptReducer();
  return isRejected ? <p role="alert">{message}</p> : children;
}

function StartFailed({ text, onRetry }: { text: PayPalPaymentMessages; onRetry: () => void }) {
  return (
    <>
      <p role="alert">{text.startFailed}</p>
      <button type="button" onClick={onRetry}>
        {text.retry}
      </button>
    </>
  );
}

type PayPalCheckoutButtonsProps = Pick<PayPalPaymentProps, 'clientId' | 'currencyCode' | 'onCancel'> &
  Pick<PayPalPaymentMessages, 'scriptFailed'> & {
    session: PayPalSession;
    fundingSourceRef: RefObject<string | undefined>;
    onApprove: (paypalOrderId: string) => Promise<void>;
    onError: () => void;
  };

function PayPalCheckoutButtons({
  clientId,
  currencyCode,
  session,
  scriptFailed,
  fundingSourceRef,
  onApprove,
  onCancel,
  onError,
}: PayPalCheckoutButtonsProps) {
  return (
    <PayPalScriptProvider
      options={{
        clientId,
        currency: currencyCode.toUpperCase(),
        intent: session.intent.toLowerCase(),
        ...(session.disableFunding && { disableFunding: session.disableFunding }),
      }}
    >
      <PayPalScriptGuard message={scriptFailed}>
        <PayPalButtons
          onClick={(data) => {
            fundingSourceRef.current = typeof data['fundingSource'] === 'string' ? data['fundingSource'] : undefined;
          }}
          createOrder={() => Promise.resolve(session.paypalOrderId)}
          onApprove={() => onApprove(session.paypalOrderId)}
          {...(onCancel && { onCancel })}
          onError={onError}
        />
      </PayPalScriptGuard>
    </PayPalScriptProvider>
  );
}

export function PayPalPayment({
  clientId,
  currencyCode,
  start,
  onSessionUnavailable,
  onApprove,
  onCompletionUnconfirmed,
  onError,
  onCancel,
  onRetryClick,
  onRestart,
  messages,
}: PayPalPaymentProps) {
  const text = { ...ENGLISH_MESSAGES, ...messages };
  const [completingPayment, setCompletingPayment] = useState(false);
  const completing = useRef(false);
  const fundingSource = useRef<string | undefined>(undefined);
  const { session, controls } = usePayPalSession(start, onSessionUnavailable, onRestart);

  async function handleApprove(paypalOrderId: string) {
    if (completing.current) return;
    completing.current = true;
    setCompletingPayment(true);
    try {
      await onApprove({ ...controls, paypalOrderId, fundingSource: fundingSource.current });
    } catch {
      onCompletionUnconfirmed();
    } finally {
      completing.current = false;
      setCompletingPayment(false);
    }
  }

  return (
    <>
      {completingPayment && <p>{text.completingPayment}</p>}
      {!completingPayment && !session && <p>{text.loading}</p>}
      {!completingPayment && session === 'failed' && (
        <StartFailed
          text={text}
          onRetry={() => {
            onRetryClick?.();
            controls.retry();
          }}
        />
      )}
      {!completingPayment && session && session !== 'failed' && (
        <PayPalCheckoutButtons
          clientId={clientId}
          currencyCode={currencyCode}
          session={session}
          scriptFailed={text.scriptFailed}
          fundingSourceRef={fundingSource}
          onApprove={handleApprove}
          {...(onCancel && { onCancel })}
          onError={() => onError(controls)}
        />
      )}
    </>
  );
}
