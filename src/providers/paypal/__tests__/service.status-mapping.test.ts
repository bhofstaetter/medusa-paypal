import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizationAged, createService, mockPayPal, order, sessionData } from '../_testing';
import { heldPaymentOf } from '../lib/orders';
import type { PayPalOrder } from '../lib/types';

const NOW = new Date('2026-03-10T12:00:00Z');
const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
const captureRoute = (id: string) => ({
  [`POST /v2/payments/authorizations/${id}/capture`]: { body: { id: 'CAP1', status: 'COMPLETED' } },
});
const requests = (calls: { method: string; path: string }[]) => calls.map((call) => `${call.method} ${call.path}`);
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });

describe('authorizePayment on an order PayPal already settled', () => {
  it.each([
    ['COMPLETED capture', { captures: [{ id: 'CAP1', status: 'COMPLETED' }] }, 'captured', 'CAP1'],
    ['PARTIALLY_REFUNDED capture', { captures: [{ id: 'CAP1', status: 'PARTIALLY_REFUNDED' }] }, 'captured', 'CAP1'],
    ['REFUNDED capture', { captures: [{ id: 'CAP1', status: 'REFUNDED' }] }, 'captured', 'CAP1'],
    ['DECLINED capture', { captures: [{ id: 'CAP1', status: 'DECLINED' }] }, 'error', null],
    ['FAILED capture', { captures: [{ id: 'CAP1', status: 'FAILED' }] }, 'error', null],
    ['PENDING capture', { captures: [{ id: 'CAP1', status: 'PENDING' }] }, 'pending', null],
    ['PENDING authorization', { authorizations: [{ id: 'AUTH1', status: 'PENDING' }] }, 'pending', null],
    ['VOIDED authorization', { authorizations: [{ id: 'AUTH1', status: 'VOIDED' }] }, 'canceled', null],
    ['DENIED authorization', { authorizations: [{ id: 'AUTH1', status: 'DENIED' }] }, 'error', null],
    ['CREATED authorization', { authorizations: [{ id: 'AUTH1', status: 'CREATED' }] }, 'authorized', null],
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
            authorizations: [{ id: 'AUTH1', status: 'CREATED' }],
            captures: [{ id: 'CAP1', status: captureStatus }],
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
    ['without purchase units', { id: 'ORDER1', status: 'APPROVED' }],
    ['with a purchase unit without amount', { ...order('APPROVED'), purchase_units: [{ custom_id: 'payses_1' }] }],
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
    mockPayPal(getOrder(order('COMPLETED', { captures: [{ id: 'CAP1', status }] })));
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toStrictEqual({ ...authorized, capture_id: 'CAP1', status });
  });

  it('keeps no authorization id when the data has none', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [{ id: 'CAP1', status: 'COMPLETED' }] })));
    const { service } = createService();

    const result = await service.capturePayment({ data: sessionData() });

    expect(result.data).toStrictEqual({ ...sessionData(), capture_id: 'CAP1', status: 'COMPLETED' });
  });
});

const statusOf = async (body: unknown) => {
  mockPayPal(getOrder(body));
  return (await createService().service.getPaymentStatus({ data: sessionData() })).status;
};

describe('getPaymentStatus', () => {
  it.each([
    ['without purchase units', { id: 'ORDER1', status: 'COMPLETED' }],
    ['without payments', order('COMPLETED')],
    ['without authorizations', order('COMPLETED', {})],
    ['with an empty authorization list', order('COMPLETED', { authorizations: [] })],
    ['with a capture only', order('COMPLETED', { captures: [{ id: 'CAP1', status: 'COMPLETED' }] })],
  ])('treats a completed order %s as authorized', async (_name, body) => {
    expect(await statusOf(body)).toBe('authorized');
  });

  it('treats a completed order with a voided authorization as canceled', async () => {
    expect(await statusOf(order('COMPLETED', { authorizations: [{ id: 'AUTH1', status: 'VOIDED' }] }))).toBe(
      'canceled',
    );
  });
});

const capturedWith = async (...authorizations: object[]) => {
  const calls = mockPayPal({
    ...getOrder(order('COMPLETED', { authorizations })),
    ...captureRoute('AUTH1'),
    ...captureRoute('AUTH2'),
  });
  await createService().service.capturePayment({ data: authorized });
  return requests(calls).at(-1);
};

describe('choosing the authorization to capture', () => {
  it.each([
    ['newest first', [authorizationAged('AUTH1', 1), authorizationAged('AUTH2', 2)]],
    ['newest last', [authorizationAged('AUTH2', 2), authorizationAged('AUTH1', 1)]],
  ])('captures the newest authorization, listed %s', async (_name, authorizations) => {
    expect(await capturedWith(...authorizations)).toBe('POST /v2/payments/authorizations/AUTH1/capture');
  });

  it('prefers an authorization with a creation time over one without', async () => {
    expect(await capturedWith({ id: 'AUTH2', status: 'CREATED' }, authorizationAged('AUTH1', 1))).toBe(
      'POST /v2/payments/authorizations/AUTH1/capture',
    );
  });

  it('takes the last one when no authorization has a creation time', async () => {
    expect(await capturedWith({ id: 'AUTH1', status: 'CREATED' }, { id: 'AUTH2', status: 'CREATED' })).toBe(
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
      id: 'AUTH1',
      status: 'CREATED',
      create_time: new Date(NOW.getTime() - HOUR_MS).toISOString(),
      expiration_time: NOW.toISOString(),
    };
    const calls = mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorization] })));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: expect.stringContaining('expired or voided'),
    });
    expect(requests(calls)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });
});

describe('missing session data', () => {
  it('names the missing field when the data is absent', async () => {
    const { service } = createService();

    await expect(service.retrievePayment({ data: undefined })).rejects.toMatchObject({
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

type Payments = NonNullable<PayPalOrder['purchase_units']>[number]['payments'];

const orderWith = (payments: Payments): PayPalOrder => ({
  id: 'ORDER1',
  status: 'COMPLETED',
  purchase_units: [{ payments }],
});
const capture = (status: string) => ({ id: 'CAP1', status });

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
