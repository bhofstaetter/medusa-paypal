import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { startPayPalPayment as start } from '../checkout';
import { PayPalCheckout } from '../PayPalCheckout';

vi.mock('../checkout', () => ({
  startPayPalPayment: vi.fn<() => Promise<unknown>>(),
  completePayPalCheckout: vi.fn<() => void>(),
}));
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn<() => void>() }) }));
// The real PayPalPayment (vitest aliases the storefront entry to its source) runs on top of a stubbed PayPal SDK
vi.mock('@paypal/react-paypal-js/sdk-v5', () => ({
  usePayPalScriptReducer: () => [{ isRejected: false }, vi.fn<() => void>()],
  PayPalScriptProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  PayPalButtons: () => <p>PayPal buttons</p>,
}));

const startMock = vi.mocked(start);
const props = { clientId: 'client-1', currencyCode: 'eur', onPaid: vi.fn<(orderId: string) => void>() };

it.each<[Awaited<ReturnType<typeof start>>, boolean[][]]>([
  [{ paypalOrderId: 'PP-1', intent: 'CAPTURE', approveUrl: 'https://paypal.test/approve' }, [[true]]],
  [{ paypalOrderId: 'PP-1', intent: 'CAPTURE' }, [[false]]],
  ['cartExpired', []],
])('reports whether the started session has an approve url (%o)', async (result, reports) => {
  startMock.mockResolvedValue(result);
  const onRedirectAvailable = vi.fn<(available: boolean) => void>();

  render(<PayPalCheckout {...props} onRedirectAvailable={onRedirectAvailable} />);
  await vi.waitFor(() => expect(startMock.mock.settledResults).toHaveLength(1));
  await vi.waitFor(() => expect(onRedirectAvailable.mock.calls).toEqual(reports));
});

// PayPalPayment starts a PayPal session for every new `start`; a callback that is new on each render must not restart it
it('starts one session and reports to the latest callback when onRedirectAvailable changes on each render', async () => {
  startMock.mockResolvedValue({ paypalOrderId: 'PP-1', intent: 'CAPTURE' });
  const first = vi.fn<(available: boolean) => void>();
  const second = vi.fn<(available: boolean) => void>();

  const { rerender } = render(<PayPalCheckout {...props} onRedirectAvailable={first} />);
  rerender(<PayPalCheckout {...props} onRedirectAvailable={second} />);
  await screen.findByText('PayPal buttons');

  expect([startMock.mock.calls.length, first.mock.calls, second.mock.calls]).toEqual([1, [], [[false]]]);
});
