import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { z } from 'zod';

import type { completePayPalCheckout } from '../../checkout';
import { completeWithOneRetry, MESSAGES } from '../../PayPalCheckout';

// Another browser or a lost cookie: PayPal's approval webhook still places the order (sandbox: 10-12 s)
const CART_NOT_IN_BROWSER =
  'Wir finden deinen Warenkorb in diesem Browser nicht. Falls du bei PayPal bezahlt hast, legen wir deine Bestellung in wenigen Sekunden selbst an. Bitte bezahle nicht erneut; melde dich bei uns, falls du keine Bestätigung bekommst.';

// The return can open in another browser that holds a cart of its own
const PAYMENT_OF_OTHER_CART =
  'Diese PayPal-Zahlung gehört nicht zum Warenkorb in diesem Browser. Hast du den Kauf in einem anderen Browser begonnen, legen wir die Bestellung dort in wenigen Sekunden selbst an; bitte bezahle nicht erneut. Sonst wurde nichts abgebucht, und du kannst an der Kasse neu bezahlen.';
const RETURN_MESSAGES = { ...MESSAGES, cartExpired: CART_NOT_IN_BROWSER, sessionReplaced: PAYMENT_OF_OTHER_CART };

function assertToken(token: string | undefined): asserts token {
  if (!token) redirect({ to: '/checkout', throw: true });
}

export const Route = createFileRoute('/paypal/return')({
  validateSearch: z.object({ token: z.string().optional() }),
  loaderDeps: ({ search }) => ({ token: search.token }),
  loader: async ({ deps }) => {
    assertToken(deps.token);
    // The token only feeds the comparison with the session; the backend completes the PayPal order stored there
    // PayPal may hold the money already: after a failed retry, tell the buyer not to pay again
    return completeWithOneRetry(deps.token, undefined).catch(() => 'paymentPending' as const);
  },
  component: ReturnPage,
});

function ReturnPage() {
  const result: Awaited<ReturnType<typeof completePayPalCheckout>> = Route.useLoaderData();
  if (typeof result === 'object') return <p>Danke für deine Bestellung {result.orderId}.</p>;
  return (
    <>
      <p role="alert">{RETURN_MESSAGES[result]}</p>
      {(result === 'cartChanged' ||
        result === 'paymentFailed' ||
        result === 'sessionReplaced' ||
        result === 'soldOut') && <Link to="/checkout">Zurück zur Kasse</Link>}
    </>
  );
}
