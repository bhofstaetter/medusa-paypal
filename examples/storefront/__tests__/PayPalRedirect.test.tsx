import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startPayPalPayment as start } from '../checkout';
import { MESSAGES } from '../PayPalCheckout';
import { PayPalRedirect } from '../PayPalRedirect';

vi.mock('../checkout', () => ({
  startPayPalPayment: vi.fn<() => Promise<unknown>>(),
  completePayPalCheckout: vi.fn<() => void>(),
}));

const startMock = vi.mocked(start);
const assign = vi.fn<(url: string) => void>();
const reload = vi.fn<() => void>();
const onPaid = vi.fn<(orderId: string) => void>();

const clickButton = () => fireEvent.click(screen.getByRole('button', { name: 'Weiter zu PayPal' }));

describe('PayPalRedirect', () => {
  beforeEach(() => {
    vi.stubGlobal('location', { assign, reload });
    render(<PayPalRedirect onPaid={onPaid} />);
  });

  // Back from PayPal can restore this page from the browser's cache, with the button disabled and the buttons holding
  // the PayPal order the redirect replaced; loading the page again starts both afresh
  it.each([
    [true, 1],
    [false, 0],
  ])('reloads the page when the browser shows it again from its cache (persisted %s)', (persisted, reloads) => {
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));

    expect(reload.mock.calls).toHaveLength(reloads);
  });

  it('stops listening for pageshow once it is gone', () => {
    cleanup();

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));

    expect(reload).not.toHaveBeenCalled();
  });

  it('sends the buyer to the approve url and keeps the button disabled', async () => {
    startMock.mockResolvedValue({
      paypalOrderId: 'PP-1',
      intent: 'CAPTURE',
      approveUrl: 'https://paypal.test/approve',
    });

    clickButton();

    await vi.waitFor(() => expect(assign.mock.calls).toHaveLength(1));
    expect(assign.mock.calls).toEqual([['https://paypal.test/approve']]);
    expect(startMock.mock.calls).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Weiter zu PayPal' }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['cartExpired', 'paymentHeld'] as const)(
    'shows the %s message and enables the button again',
    async (reason) => {
      startMock.mockResolvedValue(reason);

      clickButton();

      expect((await screen.findByRole('alert')).textContent).toBe(MESSAGES[reason]);
      expect(screen.getByRole('button', { name: 'Weiter zu PayPal' }).hasAttribute('disabled')).toBe(false);
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it('reports a placed order through onPaid', async () => {
    startMock.mockResolvedValue({ orderId: 'order_1' });

    clickButton();

    await vi.waitFor(() => expect(onPaid.mock.calls).toHaveLength(1));
    expect(onPaid.mock.calls).toEqual([['order_1']]);
    expect(assign).not.toHaveBeenCalled();
  });

  it('tells that the redirect is not set up when there is no approve url', async () => {
    startMock.mockResolvedValue({ paypalOrderId: 'PP-1', intent: 'CAPTURE' });

    clickButton();

    expect((await screen.findByRole('alert')).textContent).toBe('Die Weiterleitung zu PayPal ist nicht eingerichtet.');
    expect(screen.getByRole('button', { name: 'Weiter zu PayPal' }).hasAttribute('disabled')).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows a retry message when starting throws', async () => {
    startMock.mockRejectedValue(new Error('boom'));

    clickButton();

    expect((await screen.findByRole('alert')).textContent).toBe(
      'PayPal konnte nicht gestartet werden. Bitte versuche es erneut.',
    );
    expect(screen.getByRole('button', { name: 'Weiter zu PayPal' }).hasAttribute('disabled')).toBe(false);
  });

  it('clears the previous message on the next click', async () => {
    startMock.mockResolvedValueOnce('cartExpired');
    clickButton();
    await screen.findByRole('alert');
    startMock.mockReturnValueOnce(new Promise(() => undefined));

    clickButton();

    await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(startMock.mock.calls).toHaveLength(2);
  });
});

// Stryker turns the effect's [] into a constant non-empty list; both register the listener once, as this shows
it('registers its pageshow listener once across renders', () => {
  cleanup();
  const added = vi.spyOn(window, 'addEventListener');
  const { rerender } = render(<PayPalRedirect onPaid={onPaid} />);
  for (const next of [vi.fn<(orderId: string) => void>(), vi.fn<(orderId: string) => void>()]) {
    rerender(<PayPalRedirect onPaid={next} />);
  }

  expect(added.mock.calls.filter(([type]) => type === 'pageshow')).toHaveLength(1);
});
