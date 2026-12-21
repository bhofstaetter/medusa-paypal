import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Route } from '../routes/checkout';
import { paymentStarts } from './_medusa-backend';

const loaderData = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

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
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- Navigation: Route, ihre Loader-Daten und useRouter().invalidate
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ ...options, useLoaderData: () => loaderData.value }),
  useRouter: () => ({ invalidate: vi.fn<() => void>() }),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked createFileRoute returns the options themselves
const { component: CheckoutPage } = Route as unknown as { component: () => React.JSX.Element };

const redirectButton = () => screen.queryByRole('button', { name: 'Weiter zu PayPal' });

describe('checkout route', () => {
  it('renders the PayPal buttons and the redirect once the session has an approve url', async () => {
    paymentStarts({ paypal_order_id: 'PP-1', intent: 'CAPTURE', approve_url: 'https://paypal.test/approve' });
    loaderData.value = { currencyCode: 'eur', paypalClientId: 'client-1', placedOrderId: null };
    render(<CheckoutPage />);

    expect(await screen.findByRole('button', { name: 'Weiter zu PayPal' })).toBeTruthy();
    expect(screen.getByText('PayPal client-1 EUR')).toBeTruthy();
  });

  // Without return_url the session has no approve url, and the buyer would not come back from PayPal's page
  it('renders no redirect before a session or for one without approve url', async () => {
    paymentStarts({ paypal_order_id: 'PP-1', intent: 'CAPTURE', approve_url: 'https://paypal.test/approve' });
    loaderData.value = { currencyCode: 'eur', paypalClientId: 'client-1', placedOrderId: null };
    render(<CheckoutPage />);

    expect(redirectButton()).toBeNull();
    await screen.findByRole('button', { name: 'Weiter zu PayPal' });
    paymentStarts({ paypal_order_id: 'PP-2', intent: 'CAPTURE' });
    fireEvent.click(screen.getByRole('button', { name: 'PayPal error' }));

    await vi.waitFor(() => expect(redirectButton()).toBeNull());
    expect(await screen.findByText('PayPal client-1 EUR')).toBeTruthy();
  });
});
