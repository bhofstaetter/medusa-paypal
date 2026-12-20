import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { startPayPalPayment as start } from '../checkout';
import { PayPalCheckout } from '../PayPalCheckout';

const started = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock('../checkout', () => ({
  startPayPalPayment: vi.fn<() => Promise<unknown>>(),
  completePayPalCheckout: vi.fn<() => void>(),
}));
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn<() => void>() }) }));
vi.mock('@bhofstaetter/medusa-paypal/storefront', () => ({
  PAYPAL_PAYMENT_MESSAGES_DE: {},
  PayPalPayment: ({ start: startSession }: { start: () => Promise<unknown> }) => {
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
