import { useEffect, useRef, useState } from 'react';

export type PayPalSession = { paypalOrderId: string; intent: 'AUTHORIZE' | 'CAPTURE'; disableFunding?: string[] };
export type StartSession = () => Promise<PayPalSession | null>;
export type OnRestart = () => void | Promise<void>;
type StartResult = { key: number; session: PayPalSession | 'failed' };
export type PayPalPaymentControls = { retry: () => void; restart: () => Promise<void> };

type StartRun = {
  attempt: number;
  start: StartSession;
  pendingSession: ReturnType<StartSession>;
};

const ignoreFailedReload = () => {};

export function usePayPalSession(
  start: StartSession,
  onSessionUnavailable: () => void,
  onRestart: OnRestart | undefined,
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
