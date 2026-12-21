import { PayPalButtons, PayPalScriptProvider, usePayPalScriptReducer } from '@paypal/react-paypal-js/sdk-v5';
import { type ReactNode, useEffect, useRef, useState } from 'react';

// disableFunding: the payment data's disable_funding, the funding sources the provider option hides
type PayPalSession = { paypalOrderId: string; intent: 'AUTHORIZE' | 'CAPTURE'; disableFunding?: string[] };
type StartResult = { key: number; session: PayPalSession | 'failed' };
type PayPalPaymentControls = { retry: () => void; restart: () => Promise<void> };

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
  start: () => Promise<PayPalSession | null>;
  onSessionUnavailable: () => void;
  // fundingSource: the button the buyer clicked (paypal, card, sepa, ...), undefined if PayPal named none
  onApprove: (
    approval: PayPalPaymentControls & Pick<PayPalSession, 'paypalOrderId'> & { fundingSource: string | undefined },
  ) => Promise<void>;
  onCompletionUnconfirmed: () => void;
  onError: (controls: PayPalPaymentControls) => void;
  onCancel?: () => void;
  onRetryClick?: () => void;
  onRestart?: () => void | Promise<void>;
  messages?: Partial<PayPalPaymentMessages>;
};

type StartRun = {
  attempt: number;
  start: PayPalPaymentProps['start'];
  pendingSession: ReturnType<PayPalPaymentProps['start']>;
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
  const [started, setStarted] = useState<StartResult | null>(null);
  const [completingPayment, setCompletingPayment] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const completing = useRef(false);
  const fundingSource = useRef<string | undefined>(undefined);
  const onSessionUnavailableRef = useRef(onSessionUnavailable);
  const startRun = useRef<StartRun | null>(null);

  useEffect(() => {
    onSessionUnavailableRef.current = onSessionUnavailable;
  }, [onSessionUnavailable]);

  useEffect(() => {
    let current = true;
    function startOnce() {
      const run = startRun.current;
      if (run?.attempt === attempt && run.start === start) return run.pendingSession;
      const pendingSession = start();
      startRun.current = { attempt, start, pendingSession };
      return pendingSession;
    }
    async function startSession() {
      try {
        const result = await startOnce();
        if (!current) return;
        if (result === null) onSessionUnavailableRef.current();
        else setStarted({ key: attempt, session: result });
      } catch {
        if (current) setStarted({ key: attempt, session: 'failed' });
      }
    }
    void startSession();
    return () => {
      current = false;
    };
  }, [attempt, start]);

  const controls: PayPalPaymentControls = {
    retry: () => setAttempt((value) => value + 1),
    restart: async () => {
      try {
        await onRestart?.();
      } catch {
        // A failed reload of the storefront data must not prevent the restart of the PayPal session
      }
      setAttempt((value) => value + 1);
    },
  };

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

  const session = started?.key === attempt ? started.session : null;

  return (
    <>
      {completingPayment && <p>{text.completingPayment}</p>}
      {!completingPayment && !session && <p>{text.loading}</p>}
      {!completingPayment && session === 'failed' && (
        <>
          <p role="alert">{text.startFailed}</p>
          <button
            type="button"
            onClick={() => {
              onRetryClick?.();
              controls.retry();
            }}
          >
            {text.retry}
          </button>
        </>
      )}
      {!completingPayment && session && session !== 'failed' && (
        <PayPalScriptProvider
          options={{
            clientId,
            currency: currencyCode.toUpperCase(),
            intent: session.intent.toLowerCase(),
            ...(session.disableFunding && { disableFunding: session.disableFunding }),
          }}
        >
          <PayPalScriptGuard message={text.scriptFailed}>
            <PayPalButtons
              onClick={(data) => {
                fundingSource.current = typeof data['fundingSource'] === 'string' ? data['fundingSource'] : undefined;
              }}
              createOrder={() => Promise.resolve(session.paypalOrderId)}
              onApprove={() => handleApprove(session.paypalOrderId)}
              {...(onCancel && { onCancel })}
              onError={() => onError(controls)}
            />
          </PayPalScriptGuard>
        </PayPalScriptProvider>
      )}
    </>
  );
}
