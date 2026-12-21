import { PAYPAL_PAYMENT_MESSAGES_DE } from '@bhofstaetter/medusa-paypal/storefront';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { MESSAGES, PayPalCheckout } from '../PayPalCheckout';
import { cartIsPlaced, cartReads, noSessionBecause, paymentStarts } from './_medusa-backend';

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: createServerFn ist der Aufruf vom Browser an den Server
vi.mock('@tanstack/react-start', () => import('./_server-fn'));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- Navigation: useRouter().invalidate lädt die Route neu
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn<() => void>() }) }));
// The real PayPalPayment (vitest aliases the storefront entry to its source) runs on top of a stubbed PayPal SDK
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: das PayPal-SDK lädt PayPals Skript
vi.mock('@paypal/react-paypal-js/sdk-v5', () => ({
  usePayPalScriptReducer: () => [{ isRejected: false }, vi.fn<() => void>()],
  PayPalScriptProvider: ({ children }: { children: ReactNode }) => children,
  PayPalButtons: () => <p>PayPal buttons</p>,
}));

const props = { clientId: 'client-1', currencyCode: 'eur', onPaid: vi.fn<(orderId: string) => void>() };

const startSettled = () => vi.waitFor(() => expect(screen.queryByText(PAYPAL_PAYMENT_MESSAGES_DE.loading)).toBeNull());

it.each<[object | 'cartExpired', boolean[][]]>([
  [{ paypal_order_id: 'PP-1', intent: 'CAPTURE', approve_url: 'https://paypal.test/approve' }, [[true]]],
  [{ paypal_order_id: 'PP-1', intent: 'CAPTURE' }, [[false]]],
  ['cartExpired', []],
])('reports whether the started session has an approve url (%o)', async (session, reports) => {
  if (session !== 'cartExpired') paymentStarts(session);
  const onRedirectAvailable = vi.fn<(available: boolean) => void>();

  render(<PayPalCheckout {...props} onRedirectAvailable={onRedirectAvailable} />);
  await startSettled();
  await vi.waitFor(() => expect(onRedirectAvailable.mock.calls).toEqual(reports));
});

// PayPalPayment starts a PayPal session for every new `start`; a callback that is new on each render must not restart it
it('starts one session and reports to the latest callback when onRedirectAvailable changes on each render', async () => {
  paymentStarts({ paypal_order_id: 'PP-1', intent: 'CAPTURE' });
  const first = vi.fn<(available: boolean) => void>();
  const second = vi.fn<(available: boolean) => void>();

  const { rerender } = render(<PayPalCheckout {...props} onRedirectAvailable={first} />);
  rerender(<PayPalCheckout {...props} onRedirectAvailable={second} />);
  await screen.findByText('PayPal buttons');

  expect([cartReads(), first.mock.calls, second.mock.calls]).toEqual([1, [], [[false]]]);
});

it.each<['cartExpired' | 'paymentHeld', string]>([
  ['cartExpired', MESSAGES.cartExpired],
  ['paymentHeld', MESSAGES.paymentHeld],
])('shows the message of a start that found no session to pay (%s)', async (result, message) => {
  noSessionBecause[result]();

  render(<PayPalCheckout {...props} onRedirectAvailable={vi.fn<(available: boolean) => void>()} />);

  expect((await screen.findByRole('alert')).textContent).toBe(message);
});

it('reports the order of a cart that is already placed instead of starting a session', async () => {
  cartIsPlaced('order-1');
  const onPaid = vi.fn<(orderId: string) => void>();
  const onRedirectAvailable = vi.fn<(available: boolean) => void>();

  render(<PayPalCheckout {...props} onPaid={onPaid} onRedirectAvailable={onRedirectAvailable} />);

  await vi.waitFor(() => expect(onPaid.mock.calls).toEqual([['order-1']]));
  expect(onRedirectAvailable.mock.calls).toEqual([]);
});
