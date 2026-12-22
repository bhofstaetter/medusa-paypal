import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type PayPalSession, type StartSession, usePayPalSession } from '../use-paypal-session';

const session: PayPalSession = { paypalOrderId: 'PAYPAL_1', intent: 'AUTHORIZE' };
const freshSession: PayPalSession = { paypalOrderId: 'PAYPAL_2', intent: 'AUTHORIZE' };

function setup(start: StartSession) {
  const onSessionUnavailable = vi.fn<() => void>();
  const view = renderHook(
    (props: { start: StartSession; onSessionUnavailable: () => void }) =>
      usePayPalSession(props.start, props.onSessionUnavailable, undefined),
    { initialProps: { start, onSessionUnavailable } },
  );
  return { onSessionUnavailable, ...view };
}

function pendingStart() {
  const settle: { resolve?: (value: PayPalSession | null) => void; reject?: (reason: Error) => void } = {};
  const response = new Promise<PayPalSession | null>((resolve, reject) => {
    Object.assign(settle, { resolve, reject });
  });
  return { start: () => response, settle };
}

const actAndWait = (action: () => unknown) =>
  act(async () => {
    await action();
  });

describe('usePayPalSession', () => {
  it('reports an unavailable session to the callback of the latest render', async () => {
    const { start, settle } = pendingStart();
    const { onSessionUnavailable, rerender } = setup(start);
    const latest = vi.fn<() => void>();
    rerender({ start, onSessionUnavailable: latest });
    await actAndWait(() => settle.resolve?.(null));

    // oxlint-disable-next-line vitest/no-restricted-matchers -- prop callback
    expect(latest).toHaveBeenCalledTimes(1);
    expect(onSessionUnavailable).not.toHaveBeenCalled();
  });

  it('ignores a stale start failure when a newer session was started', async () => {
    const { start, settle } = pendingStart();
    const { onSessionUnavailable, rerender, result } = setup(start);
    await actAndWait(() => rerender({ start: () => Promise.resolve(freshSession), onSessionUnavailable }));
    await actAndWait(() => settle.reject?.(new Error('down')));

    expect(result.current.session).toEqual(freshSession);
  });

  it.each(['retry', 'restart'] as const)('starts a new session on every %s', async (control) => {
    const start = vi.fn<StartSession>().mockResolvedValue(session);
    const { result } = setup(start);
    await actAndWait(() => result.current.controls[control]());
    start.mockResolvedValue(freshSession);
    await actAndWait(() => result.current.controls[control]());

    expect(result.current.session).toEqual(freshSession);
  });

  it('never brings back the old session when a restart follows a retry', async () => {
    const start = vi
      .fn<StartSession>()
      .mockResolvedValueOnce(session)
      .mockReturnValue(new Promise(() => {}));
    const { result } = setup(start);
    await actAndWait(() => {});
    expect(result.current.session).toEqual(session);

    await actAndWait(() => result.current.controls.retry());
    await actAndWait(() => result.current.controls.restart());

    expect(result.current.session).toBeNull();
  });
});
