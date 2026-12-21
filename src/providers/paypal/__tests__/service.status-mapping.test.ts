import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  createService,
  mockPayPal,
  order,
  payPalTime,
  receivableBreakdown,
  sessionData,
  stringContaining,
} from '../_testing';
import { heldPaymentOf } from '../lib/orders';
import { PayPalOrder } from '../lib/types';
import { recordedBody, recordedReply } from './recorded';
import { captureOf, orderOf } from './unrecordable';

const NOW = new Date('2026-03-10T12:00:00Z');
const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
const captureRoute = (id: string) => ({
  [`POST /v2/payments/authorizations/${id}/capture`]: { body: recordedBody('authorize-capture-refund', 'capture') },
});
const captures = (...statuses: string[]) => ({ captures: statuses.map((status) => captureOf(status)) });
const authorizations = (...statuses: string[]) => ({
  authorizations: statuses.map((status) => authorizationAged('AUTH1', 0, status)),
});
// Deliberately malformed orders: PayPal always sends purchase units with an amount
const {
  purchase_units: [recordedUnit],
  ...recordedApproved
} = orderOf('APPROVED');
const withoutPurchaseUnits = (status: string) => {
  const { purchase_units: _units, ...rest } = orderOf(status);
  return rest;
};
const requests = (calls: { method: string; path: string }[]) => calls.map((call) => `${call.method} ${call.path}`);
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });

describe('authorizePayment on an order PayPal already settled', () => {
  it.each([
    ['COMPLETED capture', captures('COMPLETED'), 'captured', 'CAP1'],
    ['PARTIALLY_REFUNDED capture', captures('PARTIALLY_REFUNDED'), 'captured', 'CAP1'],
    ['REFUNDED capture', captures('REFUNDED'), 'captured', 'CAP1'],
    ['DECLINED capture', captures('DECLINED'), 'error', null],
    ['FAILED capture', captures('FAILED'), 'error', null],
    ['PENDING capture', captures('PENDING'), 'pending', null],
    ['PENDING authorization', authorizations('PENDING'), 'pending', null],
    ['VOIDED authorization', authorizations('VOIDED'), 'canceled', null],
    ['DENIED authorization', authorizations('DENIED'), 'error', null],
    ['CREATED authorization', authorizations('CREATED'), 'authorized', null],
  ])('maps a %s to %s', async (_name, payments, status, captureId) => {
    mockPayPal(getOrder(order('COMPLETED', payments)));
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData() });

    expect(result.status).toBe(status);
    expect(result.data).toMatchObject({ capture_id: captureId });
  });

  it.each([
    ['a COMPLETED capture', 'COMPLETED', 'captured', 'CAP1'],
    ['a DECLINED capture', 'DECLINED', 'error', null],
    ['a PENDING capture', 'PENDING', 'pending', null],
  ])(
    'lets %s decide over a CREATED authorization of the same order',
    async (_name, captureStatus, status, captureId) => {
      mockPayPal(
        getOrder(
          order('COMPLETED', {
            ...authorizations('CREATED'),
            ...captures(captureStatus),
          }),
        ),
      );
      const { service } = createService();

      const result = await service.authorizePayment({ data: sessionData() });

      expect(result.status).toBe(status);
      expect(result.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: captureId });
    },
  );

  it('returns every session field, keeping the authorization id from the data', async () => {
    mockPayPal(getOrder(order('CREATED')));
    const { service } = createService();
    const data = sessionData({ authorization_id: 'AUTH7' });

    expect(await service.authorizePayment({ data })).toStrictEqual({ status: 'pending', data });
  });

  it('drops non-string and empty values from the session data', async () => {
    mockPayPal(getOrder(order('CREATED')));
    const { service } = createService();

    const result = await service.authorizePayment({ data: sessionData({ capture_id: 42, status: '' }) });

    expect(result.data).toStrictEqual(sessionData({ capture_id: null, status: null }));
  });

  it('refuses an intent that is neither AUTHORIZE nor CAPTURE', async () => {
    const calls = mockPayPal(getOrder(order('APPROVED')));
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData({ intent: 'SALE' }) })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment data has invalid "intent"',
    });
    expect(requests(calls)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it.each([
    ['without purchase units', withoutPurchaseUnits('APPROVED')],
    [
      'with a purchase unit without amount',
      { ...recordedApproved, purchase_units: [{ ...recordedUnit, amount: undefined }] },
    ],
  ])('refuses an approved order %s', async (_name, body) => {
    mockPayPal(getOrder(body));
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal order ORDER1 does not match the payment session, refusing to authorize',
    });
  });

  it('reports a PayPal answer without any payment', async () => {
    mockPayPal({
      ...getOrder(order('APPROVED')),
      'POST /v2/checkout/orders/ORDER1/authorize': { body: order('COMPLETED') },
    });
    const { service } = createService();

    await expect(service.authorizePayment({ data: sessionData() })).rejects.toMatchObject({
      type: MedusaError.Types.UNEXPECTED_STATE,
      message: 'PayPal order ORDER1 returned no payment',
    });
  });
});

describe('capturePayment on an existing capture', () => {
  it.each(['PARTIALLY_REFUNDED', 'REFUNDED'])('adopts a %s capture', async (status) => {
    mockPayPal(getOrder(order('COMPLETED', captures(status))));
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toStrictEqual({
      ...authorized,
      capture_id: 'CAP1',
      status,
      seller_receivable_breakdown: receivableBreakdown,
    });
  });

  it('keeps no authorization id when the data has none', async () => {
    mockPayPal(getOrder(order('COMPLETED', captures('COMPLETED'))));
    const { service } = createService();

    const result = await service.capturePayment({ data: sessionData() });

    expect(result.data).toStrictEqual({
      ...sessionData(),
      capture_id: 'CAP1',
      status: 'COMPLETED',
      seller_receivable_breakdown: receivableBreakdown,
    });
  });
});

const statusOf = async (body: unknown) => {
  mockPayPal(getOrder(body));
  return (await createService().service.getPaymentStatus({ data: sessionData() })).status;
};

describe('getPaymentStatus', () => {
  it.each<[string, string, unknown]>([
    ['a CREATED order', 'pending', order('CREATED')],
    ['an APPROVED order', 'pending', order('APPROVED')],
    ['a PAYER_ACTION_REQUIRED order', 'requires_more', order('PAYER_ACTION_REQUIRED')],
    ['a VOIDED order', 'canceled', order('VOIDED')],
    ['a completed order without purchase units', 'pending', withoutPurchaseUnits('COMPLETED')],
    ['a completed order without payments', 'pending', order('COMPLETED')],
    ['a completed order with an empty authorization list', 'pending', order('COMPLETED', { authorizations: [] })],
    ['a COMPLETED capture', 'captured', order('COMPLETED', captures('COMPLETED'))],
    ['a PARTIALLY_REFUNDED capture', 'captured', order('COMPLETED', captures('PARTIALLY_REFUNDED'))],
    ['a REFUNDED capture', 'captured', order('COMPLETED', captures('REFUNDED'))],
    ['a PENDING capture', 'pending', order('COMPLETED', captures('PENDING'))],
    ['a DECLINED capture', 'error', order('COMPLETED', captures('DECLINED'))],
    ['a FAILED capture', 'error', order('COMPLETED', captures('FAILED'))],
    [
      'a COMPLETED capture of a captured authorization',
      'captured',
      order('COMPLETED', {
        authorizations: [authorizationAged('AUTH1', 1, 'CAPTURED')],
        ...captures('COMPLETED'),
      }),
    ],
    [
      'a live CREATED authorization',
      'authorized',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 1)] }),
    ],
    [
      'a live authorization next to a newer VOIDED one',
      'authorized',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 2), authorizationAged('AUTH2', 1, 'VOIDED')] }),
    ],
    [
      'an expired CREATED authorization',
      'canceled',
      order('COMPLETED', {
        authorizations: [{ ...authorizationAged('AUTH1', 1), expiration_time: payPalTime(NOW.getTime() - HOUR_MS) }],
      }),
    ],
    [
      'a PENDING authorization',
      'pending',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 0, 'PENDING')] }),
    ],
    [
      'a VOIDED authorization',
      'canceled',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 1, 'VOIDED')] }),
    ],
    [
      'a DENIED authorization',
      'error',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 1, 'DENIED')] }),
    ],
    [
      'a CAPTURED authorization whose capture PayPal does not list',
      'pending',
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 1, 'CAPTURED')] }),
    ],
  ])('maps %s to %s', async (_name, status, body) => {
    expect(await statusOf(body)).toBe(status);
  });

  it('throws instead of guessing when PayPal does not answer', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': recordedReply('order-created', 'get order unknown') });

    await expect(createService().service.getPaymentStatus({ data: sessionData() })).rejects.toMatchObject({
      message: 'PayPal get order failed: 404 INVALID_RESOURCE_ID (debug id debug15)',
    });
  });

  it('throws when the session has no PayPal order', async () => {
    await expect(
      createService().service.getPaymentStatus({ data: sessionData({ paypal_order_id: null }) }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment data is missing "paypal_order_id"',
    });
  });
});

const capturedWith = async (...listed: object[]) => {
  const calls = mockPayPal({
    ...getOrder(order('COMPLETED', { authorizations: listed })),
    ...captureRoute('AUTH1'),
    ...captureRoute('AUTH2'),
  });
  await createService().service.capturePayment({ data: authorized });
  return requests(calls).at(-1);
};

const withoutCreateTime = (id: string) => {
  const { create_time: _created, ...rest } = authorizationAged(id, 0);
  return rest;
};

describe('choosing the authorization to capture', () => {
  it.each([
    ['newest first', [authorizationAged('AUTH1', 1), authorizationAged('AUTH2', 2)]],
    ['newest last', [authorizationAged('AUTH2', 2), authorizationAged('AUTH1', 1)]],
  ])('captures the newest authorization, listed %s', async (_name, listed) => {
    expect(await capturedWith(...listed)).toBe('POST /v2/payments/authorizations/AUTH1/capture');
  });

  it('prefers an authorization with a creation time over one without', async () => {
    expect(await capturedWith(withoutCreateTime('AUTH2'), authorizationAged('AUTH1', 1))).toBe(
      'POST /v2/payments/authorizations/AUTH1/capture',
    );
  });

  it('takes the last one when no authorization has a creation time', async () => {
    expect(await capturedWith(withoutCreateTime('AUTH1'), withoutCreateTime('AUTH2'))).toBe(
      'POST /v2/payments/authorizations/AUTH2/capture',
    );
  });
});

describe('authorization age limits', () => {
  it('does not reauthorize an authorization of exactly three days', async () => {
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 3)] })),
      ...captureRoute('AUTH1'),
    });
    const { service } = createService();

    await service.capturePayment({ data: authorized });

    expect(requests(calls)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/capture',
    ]);
  });

  it('treats an authorization expiring right now as expired', async () => {
    const authorization = {
      ...authorizationAged('AUTH1', 0),
      create_time: new Date(NOW.getTime() - HOUR_MS).toISOString(),
      expiration_time: NOW.toISOString(),
    };
    const calls = mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorization] })));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining('expired or voided'),
    });
    expect(requests(calls)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });
});

describe('missing session data', () => {
  it('names the missing field when the data is absent', async () => {
    const { service } = createService();

    await expect(service.retrievePayment({})).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal payment data is missing "paypal_order_id"',
    });
  });

  it('treats an empty string as missing', async () => {
    const { service } = createService();

    await expect(service.retrievePayment({ data: sessionData({ paypal_order_id: '' }) })).rejects.toMatchObject({
      message: 'PayPal payment data is missing "paypal_order_id"',
    });
  });
});

type Payments = Parameters<typeof order>[1];

const orderWith = (payments: Payments) => PayPalOrder.parse(order('COMPLETED', payments));
const capture = (status: string) => captureOf(status);

describe('heldPaymentOf', () => {
  it.each<[string, Payments, string]>([
    ['a PENDING capture', { captures: [capture('PENDING')] }, 'CAP1'],
    ['a COMPLETED capture', { captures: [capture('COMPLETED')] }, 'CAP1'],
    ['a PARTIALLY_REFUNDED capture', { captures: [capture('PARTIALLY_REFUNDED')] }, 'CAP1'],
    ['a PENDING authorization', { authorizations: [authorizationAged('AUTH1', 0, 'PENDING')] }, 'AUTH1'],
    [
      'a PENDING authorization listed after a voided one',
      { authorizations: [authorizationAged('AUTH0', 1, 'VOIDED'), authorizationAged('AUTH1', 0, 'PENDING')] },
      'AUTH1',
    ],
  ])('finds the money PayPal holds in %s', (_name, payments, id) => {
    expect(heldPaymentOf(orderWith(payments))?.id).toBe(id);
  });

  it.each<[string, Payments]>([
    ['a REFUNDED capture', { captures: [capture('REFUNDED')] }],
    ['a DECLINED capture', { captures: [capture('DECLINED')] }],
    ...['CREATED', 'DENIED', 'VOIDED', 'CAPTURED'].map((status): [string, Payments] => [
      `a ${status} authorization`,
      { authorizations: [authorizationAged('AUTH1', 0, status)] },
    ]),
    ['an order without payments', undefined],
  ])('finds no held money in %s', (_name, payments) => {
    expect(heldPaymentOf(orderWith(payments))).toBeUndefined();
  });
});
