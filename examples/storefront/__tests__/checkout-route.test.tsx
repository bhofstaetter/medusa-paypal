import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Route } from '../routes/checkout';

const loaderData = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../checkout', () => ({ getPayPalCheckout: vi.fn<() => void>() }));
vi.mock('../PayPalCheckout', () => ({
  PayPalCheckout: (props: {
    clientId: string;
    currencyCode: string;
    onRedirectAvailable: (available: boolean) => void;
  }) => (
    <>
      <p>
        checkout {props.clientId} {props.currencyCode}
      </p>
      <button type="button" onClick={() => props.onRedirectAvailable(true)}>
        session with approve url
      </button>
      <button type="button" onClick={() => props.onRedirectAvailable(false)}>
        session without approve url
      </button>
    </>
  ),
}));
vi.mock('../PayPalRedirect', () => ({ PayPalRedirect: () => <p>redirect</p> }));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ ...options, useLoaderData: () => loaderData.value }),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked createFileRoute returns the options themselves
const { component: CheckoutPage } = Route as unknown as { component: () => React.JSX.Element };

describe('checkout route', () => {
  it('renders the PayPal buttons and the redirect once the session has an approve url', () => {
    loaderData.value = { currencyCode: 'eur', paypalClientId: 'client-1', placedOrderId: null };
    render(<CheckoutPage />);

    fireEvent.click(screen.getByRole('button', { name: 'session with approve url' }));

    expect(screen.getByText('checkout client-1 eur')).toBeTruthy();
    expect(screen.getByText('redirect')).toBeTruthy();
  });

  // Without return_url the session has no approve url, and the buyer would not come back from PayPal's page
  it('renders no redirect before a session or for one without approve url', () => {
    loaderData.value = { currencyCode: 'eur', paypalClientId: 'client-1', placedOrderId: null };
    render(<CheckoutPage />);

    expect(screen.queryByText('redirect')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'session with approve url' }));
    fireEvent.click(screen.getByRole('button', { name: 'session without approve url' }));

    expect(screen.getByText('checkout client-1 eur')).toBeTruthy();
    expect(screen.queryByText('redirect')).toBeNull();
  });
});
