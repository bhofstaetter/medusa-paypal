import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Route } from '../routes/checkout';

const loaderData = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../checkout', () => ({ getPayPalCheckout: vi.fn<() => void>() }));
vi.mock('../PayPalCheckout', () => ({
  PayPalCheckout: (props: { clientId: string; currencyCode: string }) => (
    <p>
      checkout {props.clientId} {props.currencyCode}
    </p>
  ),
}));
vi.mock('../PayPalRedirect', () => ({ PayPalRedirect: () => <p>redirect</p> }));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ ...options, useLoaderData: () => loaderData.value }),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked createFileRoute returns the options themselves
const { component: CheckoutPage } = Route as unknown as { component: () => React.JSX.Element };

describe('checkout route', () => {
  it('renders the PayPal buttons and the redirect when a client id exists', () => {
    loaderData.value = { currencyCode: 'eur', paypalClientId: 'client-1', placedOrderId: null };

    render(<CheckoutPage />);

    expect(screen.getByText('checkout client-1 eur')).toBeTruthy();
    expect(screen.getByText('redirect')).toBeTruthy();
  });
});
