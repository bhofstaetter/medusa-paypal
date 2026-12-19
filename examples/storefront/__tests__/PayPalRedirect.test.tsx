import { fireEvent, render, screen } from '@testing-library/react';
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
const onPaid = vi.fn<(orderId: string) => void>();

const clickButton = () => fireEvent.click(screen.getByRole('button', { name: 'Weiter zu PayPal' }));

describe('PayPalRedirect', () => {
  beforeEach(() => {
    vi.stubGlobal('location', { assign });
    render(<PayPalRedirect onPaid={onPaid} />);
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
