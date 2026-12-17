import { PAYPAL_PAYMENT_MESSAGES_DE, PayPalPayment } from '@bhofstaetter/medusa-paypal/storefront';
import { useRouter } from '@tanstack/react-router';
import { useCallback, useRef, useState } from 'react';

import { completePaymentLink, startPaymentLinkPayPal } from './payment-link';
import type { getPaymentLink, PaymentLinkConflict } from './payment-link';

type PaymentLinkProps = {
  linkId: string;
  token: string;
  paymentLink: Awaited<ReturnType<typeof getPaymentLink>>;
};

type Outcome = 'open' | 'paid' | 'unconfirmed' | PaymentLinkConflict;

const OUTCOME_MESSAGES: Record<Exclude<Outcome, 'open'>, string> = {
  paid: 'Danke, deine Zahlung ist eingegangen.',
  alreadyPaid: 'Diese Zahlung ist bereits eingegangen.',
  busy: 'Die Zahlung wird gerade bearbeitet – bitte kurz warten.',
  partiallyPaid: 'Teilweise bezahlt – bitte wende dich an uns.',
  unconfirmed: 'Die Zahlung konnte nicht bestätigt werden. Bitte bezahle nicht erneut, wir melden uns.',
};

const OUTCOME_BY_STATUS = { open: 'open', paid: 'alreadyPaid', partially_paid: 'partiallyPaid' } as const;

const NOT_COMPLETED_MESSAGE =
  'Die Zahlung wurde nicht abgeschlossen. Es wurde nichts abgebucht, bitte starte sie erneut.';

export function PaymentLink({ linkId, token, paymentLink }: PaymentLinkProps) {
  const router = useRouter();
  const [reported, setReported] = useState<Outcome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const startConflict = useRef<PaymentLinkConflict>('alreadyPaid');
  const start = useCallback(async () => {
    const result = await startPaymentLinkPayPal({ data: { id: linkId, token } });
    if (typeof result === 'object') return result;
    startConflict.current = result;
    return null;
  }, [linkId, token]);

  const outcome = reported ?? OUTCOME_BY_STATUS[paymentLink.status];
  const reportedConflict = reported === 'alreadyPaid' || reported === 'busy' || reported === 'partiallyPaid';
  if (outcome !== 'open') {
    return (
      <output>
        {OUTCOME_MESSAGES[outcome]}
        {reportedConflict && ' Bitte lade die Seite neu, um den aktuellen Stand zu sehen.'}
      </output>
    );
  }
  if (!paymentLink.paypalClientId) return <p role="alert">Die Online-Zahlung ist gerade nicht möglich.</p>;
  return (
    <>
      <p>
        Bestellung #{paymentLink.order_display_id}: {paymentLink.amount} {paymentLink.currency_code}
      </p>
      {notice && <p role="alert">{notice}</p>}
      <PayPalPayment
        onRestart={() => router.invalidate()}
        messages={PAYPAL_PAYMENT_MESSAGES_DE}
        clientId={paymentLink.paypalClientId}
        currencyCode={paymentLink.currency_code}
        start={start}
        onSessionUnavailable={() => setReported(startConflict.current)}
        onError={({ retry }) => retry()}
        onCompletionUnconfirmed={() => setReported('unconfirmed')}
        onApprove={async ({ restart, fundingSource }) => {
          setNotice(null);
          const result = await completePaymentLink({ data: { id: linkId, token, fundingSource } });
          if (result !== 'restart') {
            setReported(result);
            return;
          }
          setNotice(NOT_COMPLETED_MESSAGE);
          await restart();
        }}
      />
    </>
  );
}
