import { act, fireEvent, render, type RenderOptions, screen } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PAYPAL_PAYMENT_MESSAGES_DE, PayPalPayment } from '../PayPalPayment';

type Session = { paypalOrderId: string; intent: 'AUTHORIZE' | 'CAPTURE'; disableFunding?: string[] };
type ProviderOptions = { clientId: string; currency: string; intent: string; disableFunding?: string[] };

const providerOptions = vi.fn<(options: ProviderOptions) => void>();
const createdOrders = vi.fn<(orderId: string) => void>();
const script = { isRejected: false };
const buttonProps = vi.fn<(props: object) => void>();
const click: { data: Record<string, unknown> } = { data: {} };

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- ausgehender Request: das PayPal-SDK lädt sein Skript von paypal.com und spricht mit PayPal
vi.mock('@paypal/react-paypal-js/sdk-v5', () => ({
  usePayPalScriptReducer: () => [{ isRejected: script.isRejected }, vi.fn<() => void>()],
  PayPalScriptProvider: ({ options, children }: { options: ProviderOptions; children: ReactNode }) => {
    providerOptions(options);
    return children;
  },
  PayPalButtons: (props: {
    createOrder: () => Promise<string>;
    onApprove: (data: { orderID: string }, actions: object) => Promise<void>;
    onClick: (data: Record<string, unknown>, actions: object) => void;
    onCancel?: () => void;
    onError: () => void;
  }) => {
    buttonProps(props);
    const { createOrder, onApprove, onClick, onCancel, onError } = props;
    return (
      <>
        <button
          type="button"
          onClick={() => {
            onClick(click.data, {});
            void createOrder().then((orderID) => {
              createdOrders(orderID);
              return onApprove({ orderID }, {});
            });
          }}
        >
          PayPal approve
        </button>
        <button type="button" onClick={onCancel}>
          PayPal cancel
        </button>
        <button type="button" onClick={onError}>
          PayPal error
        </button>
      </>
    );
  },
}));

const session: Session = { paypalOrderId: 'PAYPAL_1', intent: 'AUTHORIZE' };
const approveButton = () => screen.findByRole('button', { name: 'PayPal approve' });

function setup(overrides: Partial<Parameters<typeof PayPalPayment>[0]> = {}, renderOptions: RenderOptions = {}) {
  const props = {
    clientId: 'client',
    currencyCode: 'eur',
    start: vi.fn<() => Promise<Session | null>>(() => Promise.resolve(session)),
    onSessionUnavailable: vi.fn<() => void>(),
    onApprove: vi.fn<() => Promise<void>>(async () => {}),
    onCompletionUnconfirmed: vi.fn<() => void>(),
    onError: vi.fn<() => void>(),
    ...overrides,
  };
  return { props, view: render(<PayPalPayment {...props} />, renderOptions) };
}

describe('PayPalPayment', () => {
  beforeEach(() => {
    providerOptions.mockClear();
    createdOrders.mockClear();
    buttonProps.mockClear();
    click.data = {};
    script.isRejected = false;
  });

  it('configures PayPal with upper-case currency and lower-case intent and creates the started order', async () => {
    setup();
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- PayPal is an external boundary
      expect(providerOptions).toHaveBeenCalledWith({ clientId: 'client', currency: 'EUR', intent: 'authorize' });
      // oxlint-disable-next-line vitest/no-restricted-matchers -- PayPal is an external boundary
      expect(createdOrders).toHaveBeenCalledWith('PAYPAL_1');
    });
  });

  it('hides the funding sources the session disables', async () => {
    setup({
      start: vi.fn<() => Promise<Session | null>>(() =>
        Promise.resolve({ ...session, disableFunding: ['card', 'paylater'] }),
      ),
    });
    await approveButton();

    expect(providerOptions.mock.lastCall).toStrictEqual([
      { clientId: 'client', currency: 'EUR', intent: 'authorize', disableFunding: ['card', 'paylater'] },
    ]);
  });

  it('passes no disableFunding when the session disables nothing', async () => {
    setup();
    await approveButton();

    expect(providerOptions.mock.lastCall).toStrictEqual([{ clientId: 'client', currency: 'EUR', intent: 'authorize' }]);
  });

  it('shows the loading hint until the session is there, then only the buttons', async () => {
    let resolveStart: ((value: Session) => void) | undefined;
    setup({
      start: vi.fn<() => Promise<Session | null>>(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      ),
    });
    expect(screen.getByText('Loading PayPal …')).toBeTruthy();
    expect(screen.queryByText('Completing payment …')).toBeNull();

    resolveStart?.(session);
    await approveButton();

    expect(screen.queryByText('Loading PayPal …')).toBeNull();
    expect(screen.queryByText('Completing payment …')).toBeNull();
  });

  it('reports an unavailable session once and shows no buttons', async () => {
    const { props } = setup({ start: vi.fn<() => Promise<Session | null>>(() => Promise.resolve(null)) });

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.onSessionUnavailable).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button', { name: 'PayPal approve' })).toBeNull();
  });

  it('starts one session when StrictMode runs the start effect twice', async () => {
    const start = vi
      .fn<() => Promise<Session | null>>()
      .mockResolvedValueOnce(session)
      .mockRejectedValue(new Error('cart already has a payment collection'));
    setup({ start }, { wrapper: StrictMode });

    expect(await approveButton()).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale start response when a newer session was started', async () => {
    let resolveStale: ((value: Session) => void) | undefined;
    const staleStart = vi.fn<() => Promise<Session | null>>(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    const { props, view } = setup({ start: staleStart });
    view.rerender(
      <PayPalPayment {...props} start={() => Promise.resolve({ paypalOrderId: 'FRESH', intent: 'CAPTURE' })} />,
    );
    await approveButton();
    await act(() => {
      resolveStale?.({ paypalOrderId: 'STALE', intent: 'AUTHORIZE' });
      return Promise.resolve();
    });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- PayPal is an external boundary
      expect(createdOrders).toHaveBeenCalledWith('FRESH');
    });
    expect(createdOrders).not.toHaveBeenCalledWith('STALE');
  });

  it('starts again after the retry click without onRetryClick', async () => {
    const start = vi
      .fn<() => Promise<Session | null>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(session);
    setup({ start });
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await approveButton()).toBeTruthy();
  });

  it('shows a failed alert and starts again after the retry click', async () => {
    const start = vi
      .fn<() => Promise<Session | null>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(session);
    const onRetryClick = vi.fn<() => void>();
    setup({ start, onRetryClick });

    expect((await screen.findByRole('alert')).textContent).toBe('PayPal could not be started.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await approveButton()).toBeTruthy();
    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(onRetryClick).toHaveBeenCalledTimes(1);
  });

  it('ignores a second approval while the first is pending and shows the completing hint', async () => {
    const onApprove = vi.fn<() => Promise<void>>(() => new Promise(() => {}));
    setup({ onApprove });
    const button = await approveButton();
    fireEvent.click(button);
    fireEvent.click(button);

    expect(await screen.findByText('Completing payment …')).toBeTruthy();
    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('shows only the completing hint while the approval waits for a restarted session', async () => {
    const start = vi
      .fn<() => Promise<Session | null>>()
      .mockResolvedValueOnce(session)
      .mockReturnValue(new Promise(() => {}));
    const onApprove = vi.fn<(controls: { restart: () => Promise<void> }) => Promise<void>>(async ({ restart }) => {
      await restart();
      await new Promise(() => {});
    });
    setup({ start, onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(start).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText('Completing payment …')).toBeTruthy();
    expect(screen.queryByText('Loading PayPal …')).toBeNull();
  });

  it('hands the PayPal order of the approved buttons to the approval', async () => {
    const onApprove = vi.fn<(approval: { paypalOrderId: string }) => Promise<void>>(async () => {});
    setup({ onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(onApprove).toHaveBeenCalledWith(expect.objectContaining({ paypalOrderId: 'PAYPAL_1' }));
    });
  });

  it('hands the funding source of the clicked button to the approval', async () => {
    click.data = { fundingSource: 'card' };
    const onApprove = vi.fn<(approval: { paypalOrderId: string; fundingSource: string | undefined }) => Promise<void>>(
      async () => {},
    );
    setup({ onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(onApprove).toHaveBeenCalledWith(
        expect.objectContaining({ paypalOrderId: 'PAYPAL_1', fundingSource: 'card' }),
      );
    });
  });

  it('hands no funding source to the approval when PayPal names none', async () => {
    click.data = { fundingSource: 7 };
    const onApprove = vi.fn<(approval: { fundingSource: string | undefined }) => Promise<void>>(async () => {});
    setup({ onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(onApprove).toHaveBeenCalledTimes(1);
    });
    expect(onApprove.mock.lastCall?.[0].fundingSource).toBeUndefined();
  });

  it('reports an unconfirmed completion when the approval throws and allows a later approval', async () => {
    const onApprove = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);
    const { props } = setup({ onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.onCompletionUnconfirmed).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(await approveButton());
    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(onApprove).toHaveBeenCalledTimes(2);
    });
  });

  it('restarts with a new session only after onRestart has finished', async () => {
    let finishReload: (() => void) | undefined;
    const onRestart = vi.fn<() => Promise<void>>(
      () =>
        new Promise((resolve) => {
          finishReload = resolve;
        }),
    );
    const onApprove = vi.fn<(controls: { restart: () => Promise<void> }) => Promise<void>>(({ restart }) => restart());
    const { props } = setup({ onApprove, onRestart });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(onRestart).toHaveBeenCalledTimes(1);
    });
    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(props.start).toHaveBeenCalledTimes(1);
    await act(() => {
      finishReload?.();
      return Promise.resolve();
    });
    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.start).toHaveBeenCalledTimes(2);
    });
  });

  it('restarts with a new session without onRestart', async () => {
    const onApprove = vi.fn<(controls: { restart: () => Promise<void> }) => Promise<void>>(({ restart }) => restart());
    const { props } = setup({ onApprove });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.start).toHaveBeenCalledTimes(2);
    });
    expect(props.onCompletionUnconfirmed).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('offline'))],
    [
      'throws',
      () => {
        throw new Error('offline');
      },
    ],
  ])('restarts even when onRestart %s', async (_, onRestart) => {
    const onApprove = vi.fn<(controls: { restart: () => Promise<void> }) => Promise<void>>(({ restart }) => restart());
    const { props } = setup({ onApprove, onRestart });
    fireEvent.click(await approveButton());

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.start).toHaveBeenCalledTimes(2);
    });
    expect(props.onCompletionUnconfirmed).not.toHaveBeenCalled();
  });

  it('retries without onRestart', async () => {
    const onRestart = vi.fn<() => Promise<void>>(async () => {});
    const onError = vi.fn<(controls: { retry: () => void }) => void>(({ retry }) => retry());
    const { props } = setup({ onError, onRestart });
    fireEvent.click(await screen.findByRole('button', { name: 'PayPal error' }));

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(props.start).toHaveBeenCalledTimes(2);
    });
    expect(onRestart).not.toHaveBeenCalled();
  });

  it('calls the cancel callback', async () => {
    const onCancel = vi.fn<() => void>();
    setup({ onCancel });
    fireEvent.click(await screen.findByRole('button', { name: 'PayPal cancel' }));

    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows all buttons PayPal offers instead of restricting the funding source', async () => {
    setup();
    await approveButton();

    expect(buttonProps.mock.lastCall?.[0]).not.toHaveProperty('fundingSource');
  });

  it('hands onCancel to PayPal only when the caller passes one', async () => {
    const { props, view } = setup();
    await approveButton();
    const without = 'onCancel' in (buttonProps.mock.lastCall?.[0] ?? { onCancel: true });
    view.rerender(<PayPalPayment {...props} onCancel={() => {}} />);
    await approveButton();
    const withCancel = 'onCancel' in (buttonProps.mock.lastCall?.[0] ?? {});

    expect({ without, withCancel }).toEqual({ without: false, withCancel: true });
  });

  it('shows an alert instead of the buttons when the PayPal script fails to load', async () => {
    script.isRejected = true;
    setup();

    expect((await screen.findByText(/PayPal could not be loaded/)).getAttribute('role')).toBe('alert');
    expect(screen.queryByRole('button', { name: 'PayPal approve' })).toBeNull();
  });

  it('replaces only the passed texts and keeps the English rest', async () => {
    script.isRejected = true;
    setup({ messages: { scriptFailed: 'Kaputt' } });

    expect((await screen.findByRole('alert')).textContent).toBe('Kaputt');
  });

  it('shows the German set when it is passed as messages', async () => {
    const start = vi.fn<() => Promise<Session | null>>().mockRejectedValue(new Error('down'));
    setup({ start, messages: PAYPAL_PAYMENT_MESSAGES_DE });

    expect((await screen.findByRole('alert')).textContent).toBe('PayPal konnte nicht gestartet werden.');
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeTruthy();
  });

  it('leaves no text of the German set empty', () => {
    expect(Object.entries(PAYPAL_PAYMENT_MESSAGES_DE).filter(([, text]) => text.trim() === '')).toEqual([]);
  });

  it('starts no second session when re-rendered with the same start', async () => {
    const { props, view } = setup();
    await approveButton();
    view.rerender(<PayPalPayment {...props} onCancel={() => {}} />);
    await approveButton();

    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(props.start).toHaveBeenCalledTimes(1);
  });

  it('starts a new session when the start function changes', async () => {
    const { props, view } = setup();
    await approveButton();
    const nextStart = vi.fn<() => Promise<Session | null>>(() => Promise.resolve(session));
    view.rerender(<PayPalPayment {...props} start={nextStart} />);
    await approveButton();

    await vi.waitFor(() => {
      // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
      expect(nextStart).toHaveBeenCalledTimes(1);
    });
  });
});
