import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PayPalOrder } from '../../../providers/paypal/client';
import { lostAuthorizationRefusalOf, stuckPaymentOf } from '../lib/abandon';
import type { AbandonableCollection } from '../lib/abandon';
import { abandonTargetOf, pendingAmountOf } from '../lib/abandon-target';

const NOW = new Date('2026-12-14T12:00:00Z');
const PAST = '2026-12-01T00:00:00Z';
const FUTURE = '2027-01-01T00:00:00Z';

type Payments = NonNullable<NonNullable<PayPalOrder['purchase_units']>[number]['payments']>;

const orderWith = (payments: Payments): PayPalOrder => ({
  id: 'ORDER1',
  status: 'COMPLETED',
  purchase_units: [{ payments }],
});
const authorization = (status: string, expiration_time = FUTURE) => ({ id: 'AUTH1', status, expiration_time });

describe('lostAuthorizationRefusalOf', () => {
  it.each([
    ['voided', authorization('VOIDED')],
    ['denied', authorization('DENIED')],
    ['expired by its expiration time', authorization('CREATED', PAST)],
  ])('lets a %s authorization without a capture pass', (_name, entry) => {
    expect(lostAuthorizationRefusalOf(orderWith({ authorizations: [entry] }), NOW)).toBeUndefined();
  });

  it.each([
    ['a live authorization', { authorizations: [authorization('CREATED')] }, 'noch gültig'],
    ['a pending authorization', { authorizations: [authorization('PENDING')] }, 'noch gültig'],
    ['a captured authorization', { authorizations: [authorization('CAPTURED')] }, 'eingezogen'],
    ['an unknown status', { authorizations: [authorization('SOMETHING_NEW')] }, 'unklar'],
    ['an expiration time that cannot be read', { authorizations: [authorization('CREATED', 'soon')] }, 'noch gültig'],
    ['no authorization', {}, 'keine Autorisierung'],
    [
      'a dead and a live authorization',
      { authorizations: [authorization('VOIDED'), authorization('CREATED')] },
      'noch gültig',
    ],
    [
      'a pending capture',
      { authorizations: [authorization('VOIDED')], captures: [{ id: 'CAP1', status: 'PENDING' }] },
      'eingezogen',
    ],
    [
      'a completed capture',
      { authorizations: [authorization('VOIDED')], captures: [{ id: 'CAP1', status: 'COMPLETED' }] },
      'eingezogen',
    ],
    [
      'a declined capture',
      { authorizations: [authorization('VOIDED')], captures: [{ id: 'CAP1', status: 'DECLINED' }] },
      'eingezogen',
    ],
  ])('refuses %s with a German reason', (_name, payments, reason) => {
    expect(lostAuthorizationRefusalOf(orderWith(payments), NOW)).toContain(reason);
  });

  it('asks to retry in an hour for an authorization that expired less than an hour ago (1 h clock-skew margin)', () => {
    const refusal = lostAuthorizationRefusalOf(
      orderWith({ authorizations: [authorization('CREATED', '2026-12-14T11:01:00Z')] }),
      NOW,
    );

    expect(refusal).toContain('in einer Stunde erneut');
    expect(refusal).not.toContain('Einzug auslösen');
  });

  it('lets an authorization pass 60 minutes after its expiration time', () => {
    const payments = { authorizations: [authorization('CREATED', '2026-12-14T11:00:00Z')] };

    expect(lostAuthorizationRefusalOf(orderWith(payments), NOW)).toBeUndefined();
  });

  it('lets a reauthorized order pass when every listed authorization is dead', () => {
    const payments = { authorizations: [authorization('VOIDED'), authorization('CREATED', PAST)] };

    expect(lostAuthorizationRefusalOf(orderWith(payments), NOW)).toBeUndefined();
  });

  it('refuses an order without purchase units', () => {
    expect(lostAuthorizationRefusalOf({ id: 'ORDER1', status: 'CREATED' }, NOW)).toContain('keine Autorisierung');
  });
});

type Payment = NonNullable<NonNullable<AbandonableCollection['payments']>[number]>;

const livePayment: Payment = {
  id: 'pay_1',
  provider_id: 'pp_paypal_paypal',
  captured_at: null,
  canceled_at: null,
  data: { paypal_order_id: 'ORDER1' },
};

const payment = (overrides: Partial<Payment>): Payment => ({ ...livePayment, ...overrides });

const hangingCollection = (overrides: Partial<AbandonableCollection> = {}): AbandonableCollection => ({
  id: 'paycol_1',
  status: 'authorized',
  amount: 100,
  currency_code: 'eur',
  metadata: { payment_link_token: 'secret' },
  cart: null,
  payments: [livePayment],
  ...overrides,
});

describe('stuckPaymentOf', () => {
  it('names the one live PayPal payment of an authorized link collection', () => {
    expect(stuckPaymentOf(hangingCollection(), false)).toEqual({
      payment_id: 'pay_1',
      paypal_order_id: 'ORDER1',
      canceled: false,
    });
  });

  it('resumes a payment that is already canceled while the collection still says authorized', () => {
    const collection = hangingCollection({ payments: [payment({ canceled_at: '2026-12-14T11:00:00Z' })] });

    expect(stuckPaymentOf(collection, false)).toMatchObject({ payment_id: 'pay_1', canceled: true });
  });

  it.each([
    ['a collection without link token', { metadata: {} }, 'keine Zahlungslink-Zahlung'],
    ['a collection that also belongs to a cart', { cart: { id: 'cart_1' } }, 'Kasse'],
    ['a collection that is not authorized', { status: 'completed' }, 'hängt nicht'],
    ['an open collection', { status: 'not_paid' }, 'hängt nicht'],
    ['a collection without payment', { payments: [] }, 'genau eine Zahlung'],
    ['a collection with two payments', { payments: [payment({}), payment({ id: 'pay_2' })] }, 'genau eine Zahlung'],
    ['a captured payment', { payments: [payment({ captured_at: '2026-12-14T11:00:00Z' })] }, 'eingezogen'],
    [
      'a payment of another provider',
      { payments: [payment({ provider_id: 'pp_system_default' })] },
      'nicht von PayPal',
    ],
    ['a payment without PayPal order', { payments: [payment({ data: {} })] }, 'PayPal-Order'],
  ])('refuses %s', (_name, overrides, reason) => {
    expect(() => stuckPaymentOf(hangingCollection(overrides), false)).toThrow(reason);
  });

  it('refuses a canceled order', () => {
    expect(() => stuckPaymentOf(hangingCollection(), true)).toThrow('storniert');
  });
});

function queryAnswering(summary: unknown) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: () => Promise.resolve({ data: [{ summary }] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

describe('pendingAmountOf', () => {
  it('reads the open amount of the order summary', async () => {
    await expect(pendingAmountOf(queryAnswering({ pending_difference: 70 }), 'order_1')).resolves.toBe(70);
  });

  it.each([
    ['no summary', undefined],
    ['a summary without pending_difference', {}],
  ])('refuses with a conflict for %s instead of counting 0', async (_name, summary) => {
    await expect(pendingAmountOf(queryAnswering(summary), 'order_1')).rejects.toMatchObject({
      type: 'conflict',
      message: expect.stringContaining('offene Betrag'),
    });
  });
});

function queryOfLink(collection: AbandonableCollection) {
  const link = { order_id: 'order_1', order: { canceled_at: null }, payment_collection: collection };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return { graph: () => Promise.resolve({ data: [link] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

describe('abandonTargetOf without PayPal credentials', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ['client id', { PAYPAL_CLIENT_ID: '', PAYPAL_CLIENT_SECRET: 'secret' }],
    ['client secret', { PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: '' }],
  ])('refuses with a conflict and asks PayPal nothing when the %s is missing', async (_name, env) => {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    const fetchStub = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchStub);

    await expect(abandonTargetOf(queryOfLink(hangingCollection()), 'paycol_1')).rejects.toMatchObject({
      type: 'conflict',
      message: 'PayPal ist nicht eingerichtet, die Zahlung kann nicht geprüft werden. Es wurde nichts geändert.',
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
