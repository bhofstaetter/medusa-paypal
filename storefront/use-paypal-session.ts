import { useEffect, useRef, useState } from 'react';

// disableFunding: the payment data's disable_funding, the funding sources the provider option hides
export type PayPalSession = { paypalOrderId: string; intent: 'AUTHORIZE' | 'CAPTURE'; disableFunding?: string[] };
type StartResult = { key: number; session: PayPalSession | 'failed' };
export type PayPalPaymentControls = { retry: () => void; restart: () => Promise<void> };

type StartRun = {
  attempt: number;
  start: () => Promise<PayPalSession | null>;
  pendingSession: Promise<PayPalSession | null>;
};

const ignoreFailedReload = () => {};

export function usePayPalSession(
  start: () => Promise<PayPalSession | null>,
  onSessionUnavailable: () => void,
  onRestart: (() => void | Promise<void>) | undefined,
) {
  const [started, setStarted] = useState<StartResult | null>(null);
  const [attempt, setAttempt] = useState(0);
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
        ignoreFailedReload();
      }
      setAttempt((value) => value + 1);
    },
  };

  const session = started?.key === attempt ? started.session : null;
  return { session, controls };
}
