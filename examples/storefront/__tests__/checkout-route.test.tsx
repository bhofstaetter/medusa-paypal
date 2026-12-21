import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Route } from '../routes/checkout';
import { answer, CART, json, sessionStarts, startedSession } from './_medusa-backend';

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: createServerFn ist der Aufruf vom Browser an den Server
vi.mock('@tanstack/react-start', () => import('./_server-fn'));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: das PayPal-SDK lädt PayPals Skript
vi.mock('@paypal/react-paypal-js/sdk-v5', () => ({
  usePayPalScriptReducer: () => [{ isRejected: false }, vi.fn<() => void>()],
  PayPalScriptProvider: ({
    options,
    children,
  }: {
    options: { clientId: string; currency: string };
    children: React.ReactNode;
  }) => (
    <>
      <p>
        PayPal {options.clientId} {options.currency}
      </p>
      {children}
    </>
  ),
  PayPalButtons: ({ onError }: { onError: () => void }) => (
    <button type="button" onClick={onError}>
      PayPal error
    </button>
  ),
}));

const renderCheckout = () => {
  answer(CART, json({ cart: { id: 'cart_1', completed_at: null, currency_code: 'eur' } }));
  const rootRoute = createRootRoute();
  const routeTreeGenWiring = { path: '/checkout', getParentRoute: () => rootRoute };
  Object.assign(Route.options, routeTreeGenWiring);
  const routeTree = rootRoute.addChildren([Route]);
  const history = createMemoryHistory({ initialEntries: ['/checkout'] });
  render(<RouterProvider router={createRouter({ routeTree, history })} />);
};

const redirectButton = () => screen.queryByRole('button', { name: 'Weiter zu PayPal' });

vi.stubEnv('PAYPAL_CLIENT_ID', 'client-1');

describe('checkout route', () => {
  it('renders the PayPal buttons and the redirect once the session has an approve url', async () => {
    sessionStarts(
      startedSession({ paypal_order_id: 'PP-1', intent: 'CAPTURE', approve_url: 'https://paypal.test/approve' }),
    );
    renderCheckout();

    expect(await screen.findByRole('button', { name: 'Weiter zu PayPal' })).toBeTruthy();
    expect(screen.getByText('PayPal client-1 EUR')).toBeTruthy();
  });

  it('renders no redirect before a session or for one without approve url', async () => {
    let startSession: ((session: Response | PromiseLike<Response>) => void) | undefined;
    sessionStarts(
      () =>
        new Promise((resolve) => {
          startSession = resolve;
        }),
    );
    renderCheckout();

    await screen.findByText('PayPal wird geladen …');
    expect(redirectButton()).toBeNull();
    startSession?.(
      startedSession({ paypal_order_id: 'PP-1', intent: 'CAPTURE', approve_url: 'https://paypal.test/approve' })(),
    );
    await screen.findByRole('button', { name: 'Weiter zu PayPal' });
    sessionStarts(startedSession({ paypal_order_id: 'PP-2', intent: 'CAPTURE' }));
    fireEvent.click(screen.getByRole('button', { name: 'PayPal error' }));

    await vi.waitFor(() => expect(redirectButton()).toBeNull());
    expect(await screen.findByText('PayPal client-1 EUR')).toBeTruthy();
  });
});
