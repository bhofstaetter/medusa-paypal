import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { BigNumber } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import { brokenAt, mockPayPal } from '../../../providers/paypal/_testing';
import { PayPalClient } from '../../../providers/paypal/client';
import { authorization as recordedAuthorization, capture, paypalOrder } from '../../paypal-reconciliation/_testing';
import { lostAuthorizationRefusalOf, stuckPaymentOf } from '../lib/abandon';
import type { AbandonableCollection } from '../lib/abandon';
import { abandonTargetOf } from '../lib/abandon-target';

const NOW = new Date('2026-12-14T12:00:00Z');
const PAST = '2026-12-01T00:00:00Z';
const FUTURE = '2027-01-01T00:00:00Z';

type Payments = Parameters<typeof paypalOrder>[0];

const orderWith = (payments: Payments) => paypalOrder(payments);
const authorization = (status: string, expiration_time = FUTURE) => ({
  ...recordedAuthorization(status),
  expiration_time,
});

describe('lostAuthorizationRefusalOf', () => {
  it.each([
    ['voided', authorization('VOIDED')],
    ['denied', authorization('DENIED')],
    ['expired by its expiration time', authorization('CREATED', PAST)],
  ])('lets a %s authorization without a capture pass', (_name, entry) => {
    expect(lostAuthorizationRefusalOf(orderWith({ authorizations: [entry] }), NOW)).toBeUndefined();
  });

  it.each([
    ['a live authorization', { authorizations: [authorization('CREATED')] }, 'still valid'],
    ['a pending authorization', { authorizations: [authorization('PENDING')] }, 'still valid'],
    ['a captured authorization', { authorizations: [authorization('CAPTURED')] }, 'already been (partially) captured'],
    ['an unknown status', { authorizations: [authorization('SOMETHING_NEW')] }, 'is unclear'],
    ['an expiration time that cannot be read', { authorizations: [authorization('CREATED', 'soon')] }, 'still valid'],
    ['no authorization', {}, 'lists no authorization'],
    [
      'a dead and a live authorization',
      { authorizations: [authorization('VOIDED'), authorization('CREATED')] },
      'still valid',
    ],
    [
      'a pending capture',
      { authorizations: [authorization('VOIDED')], captures: [capture('PENDING')] },
      'has captured money',
    ],
    [
      'a completed capture',
      { authorizations: [authorization('VOIDED')], captures: [capture('COMPLETED')] },
      'has captured money',
    ],
    [
      'a declined capture',
      { authorizations: [authorization('VOIDED')], captures: [capture('DECLINED')] },
      'has captured money',
    ],
  ])('refuses %s with an English reason', (_name, payments, reason) => {
    expect(lostAuthorizationRefusalOf(orderWith(payments), NOW)).toContain(reason);
  });

  it('asks to retry in an hour for an authorization that expired less than an hour ago (1 h clock-skew margin)', () => {
    const refusal = lostAuthorizationRefusalOf(
      orderWith({ authorizations: [authorization('CREATED', '2026-12-14T11:01:00Z')] }),
      NOW,
    );

    expect(refusal).toContain('try again in an hour');
    expect(refusal).not.toContain('trigger the capture');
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
    expect(lostAuthorizationRefusalOf(paypalOrder({}, 'CREATED'), NOW)).toContain('lists no authorization');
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
    ['a collection without link token', { metadata: {} }, 'not a payment-link payment'],
    ['a collection that also belongs to a cart', { cart: { id: 'cart_1' } }, 'checkout of a cart'],
    ['a collection that is not authorized', { status: 'completed' }, 'not stuck'],
    ['an open collection', { status: 'not_paid' }, 'not stuck'],
    ['a collection without payment', { payments: [] }, 'exactly one payment'],
    ['a collection with two payments', { payments: [payment({}), payment({ id: 'pay_2' })] }, 'exactly one payment'],
    ['a captured payment', { payments: [payment({ captured_at: '2026-12-14T11:00:00Z' })] }, 'already been captured'],
    ['a payment of another provider', { payments: [payment({ provider_id: 'pp_system_default' })] }, 'not from PayPal'],
    ['a payment without PayPal order', { payments: [payment({ data: {} })] }, 'No PayPal order'],
  ])('refuses %s', (_name, overrides, reason) => {
    expect(() => stuckPaymentOf(hangingCollection(overrides), false)).toThrow(reason);
  });

  it('refuses a canceled order', () => {
    expect(() => stuckPaymentOf(hangingCollection(), true)).toThrow('order is canceled');
  });
});

type Graph = { entity: string; filters: Record<string, unknown> };

// Answers the collection with its order only when asked as the plugin asks: by id on payment_collection
function queryOfLink(collection: AbandonableCollection, order: object | null = { id: 'order_1', canceled_at: null }) {
  const graph = ({ entity, filters }: Graph) =>
    Promise.resolve({
      data: entity === 'payment_collection' && filters['id'] === 'paycol_1' ? [{ ...collection, order }] : [],
    });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
  return { graph } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

describe('abandonTargetOf without PayPal set up', () => {
  it('refuses with a conflict', async () => {
    await expect(abandonTargetOf(queryOfLink(hangingCollection()), undefined, 'paycol_1')).rejects.toMatchObject({
      type: 'conflict',
      message: 'PayPal is not set up, the payment cannot be checked. Nothing was changed.',
    });
  });
});

describe('abandonTargetOf', () => {
  it.each([
    ['an unknown collection', 'paycol_unknown', { id: 'order_1', canceled_at: null }],
    ['a collection without order', 'paycol_1', null],
  ])('answers %s as not found', async (_name, id, order) => {
    await expect(abandonTargetOf(queryOfLink(hangingCollection(), order), undefined, id)).rejects.toMatchObject({
      type: 'not_found',
      message: 'Payment link not found',
    });
  });

  it('asks for the order id and its cancel date together with the collection', async () => {
    const graph = vi.fn<(args: Graph) => Promise<{ data: object[] }>>(() => Promise.resolve({ data: [] }));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph } as unknown as Pick<RemoteQueryFunction, 'graph'>;

    await abandonTargetOf(query, undefined, 'paycol_1').catch(() => undefined);

    const request: unknown = graph.mock.calls[0]?.[0];
    expect(request).toHaveProperty('entity', 'payment_collection');
    expect(request).toHaveProperty('fields', expect.arrayContaining(['order.id', 'order.canceled_at']));
  });

  it('refuses the collection of a canceled order', async () => {
    const order = { id: 'order_1', canceled_at: PAST };

    await expect(abandonTargetOf(queryOfLink(hangingCollection(), order), undefined, 'paycol_1')).rejects.toThrow(
      'order is canceled',
    );
  });
});

const openCollection = { id: 'paycol_2', status: 'not_paid', amount: 30, currency_code: 'eur', metadata: {} };

function target(pending: number, openCollections: object[]) {
  return targetOfSummary({ pending_difference: pending }, openCollections);
}

function targetOfSummary(summary: unknown, openCollections: object[] = []) {
  const graph = ({ entity, filters }: Graph) => {
    if (entity === 'payment_collection') {
      return Promise.resolve({
        data: filters['id'] === 'paycol_1' ? [{ ...hangingCollection(), order: { id: 'order_1' } }] : [],
      });
    }
    return Promise.resolve({
      data: [{ id: 'order_1', summary, payment_collections: openCollections }],
    });
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
  const query = { graph } as unknown as Pick<RemoteQueryFunction, 'graph'>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only request, which the function uses
  const paypal = {
    request: () => Promise.resolve(orderWith({ authorizations: [authorization('VOIDED')] })),
  } as unknown as Parameters<typeof abandonTargetOf>[1];
  return abandonTargetOf(query, paypal, 'paycol_1');
}

describe('the open amount of abandonTargetOf', () => {
  it('reads the open amount of the order summary', async () => {
    await expect(targetOfSummary({ pending_difference: 70 })).resolves.toMatchObject({ replacement_amount: 70 });
  });

  it.each([
    ['no summary', undefined],
    ['a summary without pending_difference', {}],
  ])('refuses with a conflict for %s instead of counting 0', async (_name, summary) => {
    const refusal = targetOfSummary(summary);
    await expect(refusal).rejects.toMatchObject({ type: 'conflict' });
    await expect(refusal).rejects.toThrow('open amount');
  });
});

describe('abandonTargetOf of a stuck payment whose authorization is gone', () => {
  const base = {
    payment_id: 'pay_1',
    paypal_order_id: 'ORDER1',
    canceled: false,
    order_id: 'order_1',
    payment_collection_id: 'paycol_1',
    amount: 100,
    currency_code: 'eur',
  };

  it('asks for a replacement collection when money is open and no collection is open', async () => {
    await expect(target(70, [])).resolves.toEqual({ ...base, replacement_amount: 70, needs_replacement: true });
  });

  it('asks for none when the order already has an open collection', async () => {
    await expect(target(70, [openCollection])).resolves.toEqual({
      ...base,
      replacement_amount: 70,
      needs_replacement: false,
    });
  });

  it('asks for none when nothing is open', async () => {
    await expect(target(0, [])).resolves.toEqual({ ...base, replacement_amount: 0, needs_replacement: false });
  });

  it('asks for none when the open amount is a BigNumber within MEDUSA_EPSILON', async () => {
    await expect(targetOfSummary({ pending_difference: new BigNumber(0.00005) })).resolves.toEqual({
      ...base,
      replacement_amount: 0,
      needs_replacement: false,
    });
  });

  it.each([
    ['a raw value', { value: '70', precision: 20 }],
    ['a numeric string', '70'],
  ])('reads the open amount given as %s as a number', async (_name, pending) => {
    await expect(targetOfSummary({ pending_difference: pending })).resolves.toEqual({
      ...base,
      replacement_amount: 70,
      needs_replacement: true,
    });
  });
});

describe('abandonTargetOf with a PayPal answer that does not have the shape it reads', () => {
  it('refuses with an unclear status when the authorization has no status', async () => {
    const authorizationStatus = ['purchase_units', 0, 'payments', 'authorizations', 0, 'status'];
    mockPayPal({
      'GET /v2/checkout/orders/ORDER1': {
        body: brokenAt(paypalOrder({ authorizations: [recordedAuthorization('CREATED')] }), authorizationStatus),
      },
    });
    const paypal = new PayPalClient('id', 'secret', 'sandbox');

    await expect(abandonTargetOf(queryOfLink(hangingCollection()), paypal, 'paycol_1')).rejects.toThrow(
      'The status of the authorization at PayPal (undefined) is unclear. Nothing was changed.',
    );
  });
});
