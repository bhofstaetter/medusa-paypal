import type { IPaymentModuleService, Logger, RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import { recordCartFundingSource, recordPayPalFundingSource } from '../index';
import { recordedLocking } from './recorded-locking';

type Session = {
  id: string;
  provider_id: string;
  status: string;
  amount: number;
  currency_code: string;
  data: Record<string, unknown> | null;
};

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'payses_1',
  provider_id: 'pp_paypal_paypal',
  status: 'pending',
  amount: 110,
  currency_code: 'eur',
  data: { paypal_order_id: 'ORDER1', paypal_checkout: { items: [] } },
  ...overrides,
});

function depsOf({ failing = false } = {}) {
  const updatePaymentSession = vi.fn<(update: object) => Promise<void>>(() =>
    failing ? Promise.reject(new MedusaError(MedusaError.Types.DB_ERROR, 'database down')) : Promise.resolve(),
  );
  const warn = vi.fn<(message: string) => void>();
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub has only the method the function uses
    payment: { updatePaymentSession } as unknown as IPaymentModuleService,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub has only warn
    logger: { warn } as unknown as Logger,
    updatePaymentSession,
    warn,
  };
}

describe('recordPayPalFundingSource', () => {
  it('stores the funding source in the pending PayPal session and keeps its data', async () => {
    const deps = depsOf();

    await recordPayPalFundingSource(
      deps,
      [null, session({ id: 'payses_0', provider_id: 'pp_stripe_stripe' }), session()],
      { paypal_funding_source: 'card' },
    );

    expect(deps.updatePaymentSession).toHaveBeenCalledExactlyOnceWith({
      id: 'payses_1',
      amount: 110,
      currency_code: 'eur',
      data: { paypal_order_id: 'ORDER1', paypal_checkout: { items: [] }, funding_source: 'card' },
    });
  });

  it('passes a session without data on to Medusa, whose provider refuses data without a PayPal order (service.session.update.test.ts), so the write fails and is logged', async () => {
    const deps = depsOf();

    await recordPayPalFundingSource(deps, [session({ data: null })], { paypal_funding_source: 'paylater' });

    expect(deps.updatePaymentSession).toHaveBeenCalledExactlyOnceWith({
      id: 'payses_1',
      amount: 110,
      currency_code: 'eur',
      data: { funding_source: 'paylater' },
    });
  });

  it.each([
    ['no body', undefined],
    ['a body without the field', { token: 'x' }],
    ['a number', { paypal_funding_source: 7 }],
    ['an empty string', { paypal_funding_source: '' }],
    ['upper case', { paypal_funding_source: 'CARD' }],
    ['markup', { paypal_funding_source: '<b>card</b>' }],
    ['more than 20 characters', { paypal_funding_source: 'a'.repeat(21) }],
  ])('ignores %s', async (_name, body) => {
    const deps = depsOf();

    await recordPayPalFundingSource(deps, [session()], body);

    expect(deps.updatePaymentSession).not.toHaveBeenCalled();
  });

  it('accepts the longest allowed identifier', async () => {
    const deps = depsOf();

    await recordPayPalFundingSource(deps, [session({ data: {} })], { paypal_funding_source: 'p24'.padEnd(20, 'x') });

    expect(deps.updatePaymentSession).toHaveBeenCalledExactlyOnceWith({
      id: 'payses_1',
      amount: 110,
      currency_code: 'eur',
      data: { funding_source: 'p24'.padEnd(20, 'x') },
    });
  });

  it.each(['authorized', 'captured', 'pending_authorization', 'error'])(
    'leaves a PayPal session in status %s unchanged',
    async (status) => {
      const deps = depsOf();

      await recordPayPalFundingSource(deps, [session({ status })], { paypal_funding_source: 'card' });

      expect(deps.updatePaymentSession).not.toHaveBeenCalled();
    },
  );

  it('ignores a collection without sessions', async () => {
    const deps = depsOf();

    await recordPayPalFundingSource(deps, undefined, { paypal_funding_source: 'card' });

    expect(deps.updatePaymentSession).not.toHaveBeenCalled();
  });

  it('logs a failed write instead of stopping the payment', async () => {
    const deps = depsOf({ failing: true });

    await recordPayPalFundingSource(deps, [session()], { paypal_funding_source: 'card' });

    expect(deps.warn).toHaveBeenCalledExactlyOnceWith(
      '[paypal] could not record funding source "card" of payment session payses_1: database down',
    );
  });
});

function cartDepsOf(cart: object | undefined) {
  const { locking, realLocking, acquiredKeys, isHeld } = recordedLocking();
  const heldAtRead: boolean[] = [];
  const graph = vi.fn<(config: object) => Promise<{ data: object[] }>>(async () => {
    heldAtRead.push(await isHeld('cart_1'));
    return { data: cart ? [cart] : [] };
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub has only graph, which the function uses
  const query = { graph } as unknown as Pick<RemoteQueryFunction, 'graph'>;
  return { ...depsOf(), query, locking, realLocking, graph, acquiredKeys, heldAtRead, isHeld };
}

describe('recordCartFundingSource', () => {
  it('stores the funding source under the lock of the cart completion', async () => {
    const deps = cartDepsOf({ payment_collection: { payment_sessions: [session()] } });

    await recordCartFundingSource(deps, 'cart_1', { paypal_funding_source: 'sepa' });

    expect({
      locked: deps.acquiredKeys(),
      heldAtRead: deps.heldAtRead,
      heldAfter: await deps.isHeld('cart_1'),
    }).toEqual({ locked: ['cart_1'], heldAtRead: [true], heldAfter: false });
    expect(deps.graph).toHaveBeenCalledExactlyOnceWith({
      entity: 'cart',
      fields: [
        'payment_collection.payment_sessions.id',
        'payment_collection.payment_sessions.provider_id',
        'payment_collection.payment_sessions.status',
        'payment_collection.payment_sessions.amount',
        'payment_collection.payment_sessions.currency_code',
        'payment_collection.payment_sessions.data',
      ],
      filters: { id: 'cart_1' },
    });
    expect(deps.updatePaymentSession).toHaveBeenCalledExactlyOnceWith({
      id: 'payses_1',
      amount: 110,
      currency_code: 'eur',
      data: { paypal_order_id: 'ORDER1', paypal_checkout: { items: [] }, funding_source: 'sepa' },
    });
  });

  it('neither locks nor reads the cart without a valid funding source', async () => {
    const deps = cartDepsOf({ payment_collection: { payment_sessions: [session()] } });

    await recordCartFundingSource(deps, 'cart_1', { paypal_funding_source: 'Card!' });

    expect(deps.acquiredKeys()).toEqual([]);
    expect(deps.graph).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown cart', undefined],
    ['a cart without payment collection', {}],
  ])('ignores %s', async (_name, cart) => {
    const deps = cartDepsOf(cart);

    await recordCartFundingSource(deps, 'cart_1', { paypal_funding_source: 'card' });

    expect(deps.updatePaymentSession).not.toHaveBeenCalled();
  });

  it('logs a lock that is not granted instead of stopping the completion', async () => {
    const deps = cartDepsOf({ payment_collection: { payment_sessions: [session()] } });
    await deps.realLocking.acquire('cart_1', { ownerId: 'cart-completion' });

    vi.useFakeTimers();
    const recording = recordCartFundingSource(deps, 'cart_1', { paypal_funding_source: 'card' });
    await vi.advanceTimersByTimeAsync(31_000);
    await recording;
    vi.useRealTimers();

    expect(deps.warn).toHaveBeenCalledExactlyOnceWith(
      '[paypal] could not record funding source "card" of cart cart_1: Failed to acquire lock for key "cart_1"',
    );
    expect(deps.updatePaymentSession).not.toHaveBeenCalled();
  });
});
