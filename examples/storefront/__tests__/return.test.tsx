import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { completeWithOneRetry, MESSAGES } from '../PayPalCheckout';
import { Route } from '../routes/paypal/return';

const loaderData = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock('../checkout', () => ({
  completePayPalCheckout: vi.fn<() => void>(),
  startPayPalPayment: vi.fn<() => void>(),
}));
vi.mock('../PayPalCheckout', async (importActual) => ({
  ...(await importActual<typeof import('../PayPalCheckout')>()),
  completeWithOneRetry: vi.fn<(id: string, funding: string | undefined) => Promise<unknown>>(),
}));
vi.mock('@tanstack/react-router', async (importActual) => ({
  createFileRoute: (path: string) => (options: object) => ({ ...options, path, useLoaderData: () => loaderData.value }),
  redirect: (await importActual<typeof import('@tanstack/react-router')>()).redirect,
  Link: ({ to, children }: { to: string; children: string }) => <a href={to}>{children}</a>,
}));

const completeMock = vi.mocked(completeWithOneRetry);
const {
  path,
  validateSearch,
  loaderDeps,
  loader,
  component: ReturnPage,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked createFileRoute returns the options themselves
} = Route as unknown as {
  path: string;
  validateSearch: { parse: (search: unknown) => unknown };
  loaderDeps: (context: { search: { token?: string } }) => unknown;
  loader: (context: { deps: { token?: string } }) => Promise<unknown>;
  component: () => React.JSX.Element;
};

describe('paypal return loader', () => {
  beforeEach(() => {
    completeMock.mockResolvedValue({ orderId: 'order_1' });
  });

  it('is the route PayPal returns to and takes the token from its search', () => {
    expect(path).toBe('/paypal/return');
    expect(validateSearch.parse({ token: 'PP-1' })).toEqual({ token: 'PP-1' });
    expect(validateSearch.parse({})).toEqual({});
    expect(loaderDeps({ search: { token: 'PP-1' } })).toEqual({ token: 'PP-1' });
  });

  it('redirects to the checkout without a token and completes nothing', async () => {
    await expect(loader({ deps: {} })).rejects.toHaveProperty('options', {
      to: '/checkout',
      throw: true,
      statusCode: 307,
    });

    expect(completeMock).not.toHaveBeenCalled();
  });

  it('completes with the token and returns the result', async () => {
    await expect(loader({ deps: { token: 'PP-1' } })).resolves.toEqual({ orderId: 'order_1' });

    expect(completeMock).toHaveBeenCalledExactlyOnceWith('PP-1', undefined);
  });

  it('reports paymentPending when completing keeps failing', async () => {
    completeMock.mockRejectedValue(new Error('down'));

    await expect(loader({ deps: { token: 'PP-1' } })).resolves.toBe('paymentPending');
  });
});

describe('ReturnPage', () => {
  it('thanks the buyer for the order', () => {
    loaderData.value = { orderId: 'order_1' };

    render(<ReturnPage />);

    expect(screen.getByText('Danke für deine Bestellung order_1.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // Measured in the sandbox: without the cart cookie PayPal's approval webhook still places the order, 10-12 s later
  it('tells a buyer whose cart is not in this browser not to pay again', () => {
    loaderData.value = 'cartExpired';

    render(<ReturnPage />);

    expect(screen.getByRole('alert').textContent).toBe(
      'Wir finden deinen Warenkorb in diesem Browser nicht. Falls du bei PayPal bezahlt hast, legen wir deine Bestellung in wenigen Sekunden selbst an. Bitte bezahle nicht erneut; melde dich bei uns, falls du keine Bestätigung bekommst.',
    );
    expect(screen.queryByRole('link')).toBeNull();
  });

  // The return can open in another browser whose cart has its own PayPal session, while the webhook places the order
  it('tells a buyer whose payment belongs to another cart not to pay again', () => {
    loaderData.value = 'sessionReplaced';

    render(<ReturnPage />);

    expect(screen.getByRole('alert').textContent).toBe(
      'Diese PayPal-Zahlung gehört nicht zum Warenkorb in diesem Browser. Hast du den Kauf in einem anderen Browser begonnen, legen wir die Bestellung dort in wenigen Sekunden selbst an; bitte bezahle nicht erneut. Sonst wurde nichts abgebucht, und du kannst an der Kasse neu bezahlen.',
    );
    expect(screen.getByRole('link', { name: 'Zurück zur Kasse' }).getAttribute('href')).toBe('/checkout');
  });

  it.each(Object.entries(MESSAGES).filter(([reason]) => reason !== 'cartExpired' && reason !== 'sessionReplaced'))(
    'shows the %s message',
    (reason, text) => {
      loaderData.value = reason;

      render(<ReturnPage />);

      expect(screen.getByRole('alert').textContent).toBe(text);
      const offersCheckout = ['cartChanged', 'paymentFailed', 'sessionReplaced', 'soldOut'].includes(reason);
      const link = screen.queryByRole('link', { name: 'Zurück zur Kasse' });
      expect(link?.getAttribute('href') ?? null).toBe(offersCheckout ? '/checkout' : null);
    },
  );
});
