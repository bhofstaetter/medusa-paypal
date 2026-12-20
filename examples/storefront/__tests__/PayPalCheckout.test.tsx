import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { startPayPalPayment as start } from '../checkout';
import { PayPalCheckout } from '../PayPalCheckout';

const started = vi.hoisted(() => ({
  value: undefined as unknown,
  latest: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock('../checkout', () => ({
  startPayPalPayment: vi.fn<() => Promise<unknown>>(),
  completePayPalCheckout: vi.fn<() => void>(),
}));
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn<() => void>() }) }));
vi.mock('@bhofstaetter/medusa-paypal/storefront', () => ({
  PAYPAL_PAYMENT_MESSAGES_DE: {},
  PayPalPayment: ({ start: startSession }: { start: () => Promise<unknown> }) => {
    started.latest = startSession;
    started.value ??= startSession();
    return null;
  },
}));

const startMock = vi.mocked(start);

it.each<[Awaited<ReturnType<typeof start>>, boolean[][]]>([
  [{ paypalOrderId: 'PP-1', intent: 'CAPTURE', approveUrl: 'https://paypal.test/approve' }, [[true]]],
  [{ paypalOrderId: 'PP-1', intent: 'CAPTURE' }, [[false]]],
  ['cartExpired', []],
])('reports whether the started session has an approve url (%o)', async (result, reports) => {
  started.value = undefined;
  startMock.mockResolvedValue(result);
  const onRedirectAvailable = vi.fn<(available: boolean) => void>();

  render(
    <PayPalCheckout
      clientId="client-1"
      currencyCode="eur"
      onPaid={vi.fn<(orderId: string) => void>()}
      onRedirectAvailable={onRedirectAvailable}
    />,
  );
  await started.value;

  expect(onRedirectAvailable.mock.calls).toEqual(reports);
});

it('reports to the callback of the latest render when the buttons start a session again', async () => {
  started.value = undefined;
  startMock.mockResolvedValue({ paypalOrderId: 'PP-1', intent: 'CAPTURE' });
  const first = vi.fn<(available: boolean) => void>();
  const second = vi.fn<(available: boolean) => void>();
  const props = { clientId: 'client-1', currencyCode: 'eur', onPaid: vi.fn<(orderId: string) => void>() };

  const { rerender } = render(<PayPalCheckout {...props} onRedirectAvailable={first} />);
  rerender(<PayPalCheckout {...props} onRedirectAvailable={second} />);
  await started.value;
  first.mockClear();
  await started.latest?.();

  expect([first.mock.calls, second.mock.calls]).toEqual([[], [[false]]]);
});
