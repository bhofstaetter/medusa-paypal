import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  createService,
  errorBody,
  mockPayPal,
  order,
  sessionData,
  stringContaining,
} from '../_testing';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T12:00:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const getOrder = (...authorizations: object[]) => ({
  'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED', { authorizations }) },
});
const captureRoute = (id: string) => ({
  [`POST /v2/payments/authorizations/${id}/capture`]: { body: { id: 'CAP1', status: 'COMPLETED' } },
});
const reauthorizeRoute = (reply: { status?: number; body?: unknown }) => ({
  'POST /v2/payments/authorizations/AUTH1/reauthorize': reply,
});
const requests = (calls: { method: string; path: string }[]) => calls.map((call) => `${call.method} ${call.path}`);
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });

describe('capturePayment after the honor period', () => {
  it('reauthorizes a five day old authorization and captures the new one', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 5)),
      ...reauthorizeRoute({ status: 201, body: { id: 'AUTH2', status: 'CREATED' } }),
      ...captureRoute('AUTH2'),
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toEqual({ ...authorized, authorization_id: 'AUTH2', capture_id: 'CAP1', status: 'COMPLETED' });
    expect(requests(calls)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/reauthorize',
      'POST /v2/payments/authorizations/AUTH2/capture',
    ]);
    expect(calls[1]?.headers['paypal-request-id']).toBe('payses_1-reauthorize-AUTH1');
    expect(calls[2]?.headers['paypal-request-id']).toBe('payses_1-capture-AUTH2');
  });

  it('captures a two day old authorization without reauthorizing', async () => {
    const calls = mockPayPal({ ...getOrder(authorizationAged('AUTH1', 2)), ...captureRoute('AUTH1') });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: 'CAP1' });
    expect(requests(calls)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH1/capture',
    ]);
  });

  it('refuses an authorization past its expiration time without a request', async () => {
    const calls = mockPayPal(getOrder(authorizationAged('AUTH1', 30)));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining('expired or voided, the payment can no longer be captured; for a checkout order'),
    });
    expect(requests(calls)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('captures only the newest authorization when a retry finds the reauthorized one', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 5, 'CREATED'), authorizationAged('AUTH2', 0)),
      ...captureRoute('AUTH2'),
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ authorization_id: 'AUTH2', capture_id: 'CAP1' });
    expect(requests(calls)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/authorizations/AUTH2/capture',
    ]);
  });

  it('ignores a voided authorization when picking the one to capture', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 1), authorizationAged('AUTH2', 0, 'VOIDED')),
      ...captureRoute('AUTH1'),
    });
    const { service } = createService();

    await service.capturePayment({ data: authorized });

    expect(requests(calls)).toContain('POST /v2/payments/authorizations/AUTH1/capture');
  });

  it('captures directly when PayPal says the reauthorization is too soon', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 4)),
      ...reauthorizeRoute({ status: 422, body: errorBody('UNPROCESSABLE_ENTITY', 'REAUTHORIZATION_TOO_SOON') }),
      ...captureRoute('AUTH1'),
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: 'CAP1' });
    expect(requests(calls)).toContain('POST /v2/payments/authorizations/AUTH1/capture');
  });

  it('captures the original authorization when the reauthorization fails otherwise', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 5)),
      ...reauthorizeRoute({ status: 422, body: errorBody('UNPROCESSABLE_ENTITY', 'AUTH_CURRENCY_MISMATCH') }),
      ...captureRoute('AUTH1'),
    });
    const { service } = createService();

    const result = await service.capturePayment({ data: authorized });

    expect(result.data).toMatchObject({ authorization_id: 'AUTH1', capture_id: 'CAP1' });
    expect(requests(calls)).toContain('POST /v2/payments/authorizations/AUTH1/capture');
  });

  it('refuses when the order holds no capturable authorization', async () => {
    mockPayPal(getOrder(authorizationAged('AUTH1', 1, 'VOIDED')));
    const { service } = createService();

    await expect(service.capturePayment({ data: authorized })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
    });
  });
});

describe('cancelPayment after a reauthorization', () => {
  it('voids the newest active authorization instead of the one in the data', async () => {
    const calls = mockPayPal({
      ...getOrder(authorizationAged('AUTH1', 5), authorizationAged('AUTH2', 0)),
      'POST /v2/payments/authorizations/AUTH2/void': { status: 204 },
    });
    const { service } = createService();

    const result = await service.cancelPayment({ data: authorized, context: { idempotency_key: 'pay_1' } });

    expect(result.data).toMatchObject({ status: 'VOIDED', authorization_id: 'AUTH2' });
    expect(requests(calls)).toContain('POST /v2/payments/authorizations/AUTH2/void');
  });
});
