import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  authorizedPayments,
  capturedPayments,
  createService,
  errorBody,
  mockPayPal,
  objectContaining,
  order,
  sessionData,
  stringContaining,
  stringMatching,
} from '../_testing';
import { recordedBody, recordedReply } from './recorded';
import { authorizationOf, captureOf } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const getOrder = (body: unknown) => ({ 'GET /v2/checkout/orders/ORDER1': { body } });
const authorized = sessionData({ authorization_id: 'AUTH1', status: 'COMPLETED' });

const voidRoute = (reply: { status?: number; body?: unknown }) => ({
  'POST /v2/payments/authorizations/AUTH1/void': reply,
});
const cancelOfPayment = { idempotency_key: 'pay_1' };

describe('cancelPayment', () => {
  it('is a no-op before authorization without a capture', async () => {
    const calls = mockPayPal(getOrder(order('CREATED')));
    const { service } = createService();

    expect(await service.cancelPayment({ data: sessionData(), context: cancelOfPayment })).toEqual({
      data: sessionData(),
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('refuses to cancel while PayPal holds a pending capture', async () => {
    mockPayPal(getOrder(order('COMPLETED', { captures: [{ ...captureOf('PENDING'), id: 'CAP9' }] })));
    const { service, logged } = createService();

    await expect(service.cancelPayment({ data: sessionData(), context: cancelOfPayment })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
    });
    expect(logged).toEqual([stringMatching(/\[paypal\].*payses_1.*ORDER1.*CAP9.*PENDING/)]);
  });

  it('voids the authorization from the data when Medusa cancels its payment', async () => {
    const calls = mockPayPal({ ...getOrder(order('COMPLETED', authorizedPayments)), ...voidRoute({ status: 204 }) });
    const { service } = createService();

    const result = await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect(result.data).toEqual({ ...authorized, status: 'VOIDED' });
    expect(calls[1]?.headers['paypal-request-id']).toMatch(/^payses_1-void-[0-9a-f-]{36}$/);
  });

  it('sends a new void request id per cancel, so PayPal cannot replay an earlier refusal', async () => {
    const calls = mockPayPal({ ...getOrder(order('COMPLETED', authorizedPayments)), ...voidRoute({ status: 204 }) });
    const { service } = createService();

    await service.cancelPayment({ data: authorized, context: cancelOfPayment });
    await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    const requestIds = calls
      .filter((call) => call.path.endsWith('/void'))
      .map((call) => call.headers['paypal-request-id']);
    expect(new Set(requestIds).size).toBe(2);
  });

  it('keeps the void request id when the client retries one cancel after a server error', async () => {
    let attempts = 0;
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      'POST /v2/payments/authorizations/AUTH1/void': () => {
        attempts += 1;
        return attempts === 1 ? { status: 503, body: errorBody('SERVICE_UNAVAILABLE') } : { status: 204 };
      },
    });
    const { service } = createService();

    await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    const requestIds = calls
      .filter((call) => call.path.endsWith('/void'))
      .map((call) => call.headers['paypal-request-id']);
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(1);
  });

  it('voids the authorization found at PayPal when the data lacks its id', async () => {
    const calls = mockPayPal({ ...getOrder(order('COMPLETED', authorizedPayments)), ...voidRoute({ status: 204 }) });
    const { service } = createService();

    const result = await service.cancelPayment({ data: sessionData(), context: cancelOfPayment });

    expect(result.data).toEqual(sessionData({ status: 'VOIDED', authorization_id: 'AUTH1' }));
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain('POST /v2/payments/authorizations/AUTH1/void');
  });

  it('succeeds without a void request when PayPal already voided the authorization', async () => {
    const calls = mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorizationOf('VOIDED')] })));
    const { service } = createService();

    const result = await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect(result.data).toEqual({ ...authorized, status: 'VOIDED' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['denied', authorizationOf('DENIED')],
    ['expired by its time', { ...authorizationOf('CREATED'), expiration_time: '2026-03-01T00:00:00Z' }],
  ])('sends no void for an authorization that is %s', async (_name, authorization) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const calls = mockPayPal(getOrder(order('COMPLETED', { authorizations: [authorization] })));
    const { service } = createService();

    const result = await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect(result.data).toEqual({ ...authorized, status: 'VOIDED' });
    expect(calls).toHaveLength(1);
  });

  const AUTH1_VOIDED = { ...authorizationOf('VOIDED'), create_time: '2026-03-01T00:00:00Z' };
  const AUTH2_EXPIRED = {
    ...authorizationOf('CREATED'),
    id: 'AUTH2',
    create_time: '2026-03-02T00:00:00Z',
    expiration_time: '2026-03-03T00:00:00Z',
  };

  it('sends no void after a reauthorization when every listed authorization holds no money', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const calls = mockPayPal(getOrder(order('COMPLETED', { authorizations: [AUTH1_VOIDED, AUTH2_EXPIRED] })));
    const { service } = createService();

    const result = await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect(result.data).toMatchObject({ status: 'VOIDED' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [
      'an earlier authorization is still alive',
      { ...authorizationOf('PENDING'), create_time: AUTH1_VOIDED.create_time },
      AUTH2_EXPIRED,
    ],
    [
      'the newest authorization is still alive',
      AUTH1_VOIDED,
      { ...AUTH2_EXPIRED, expiration_time: '2026-04-01T00:00:00Z' },
    ],
  ])('still sends a void when %s', async (_name, first, second) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', { authorizations: [first, second] })),
      'POST /v2/payments/authorizations/AUTH2/void': { status: 204 },
    });
    const { service } = createService();

    await service.cancelPayment({ data: authorized, context: cancelOfPayment }).catch(() => undefined);

    expect(calls.map((call) => call.path).some((path) => path.endsWith('/void'))).toBe(true);
  });

  it.each([
    ['59 minutes 59 seconds after its expiration time', '2026-03-01T00:59:59Z', true],

    ['1 hour after its expiration time', '2026-03-01T01:00:00Z', false],
  ])('voids an authorization %s: %s', async (_name, now, voids) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const authorization = { ...authorizationOf('CREATED'), expiration_time: '2026-03-01T00:00:00Z' };
    const calls = mockPayPal({
      ...getOrder(order('COMPLETED', { authorizations: [authorization] })),
      ...voidRoute({ status: 204 }),
    });

    await createService().service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect(calls.some((call) => call.path.endsWith('/void'))).toBe(voids);
  });

  it('treats a void that fails after PayPal voided the authorization as done, without an alarm', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      ...voidRoute(recordedReply('void-authorization', 'void again')),
      'GET /v2/payments/authorizations/AUTH1': { body: recordedBody('void-authorization', 'get authorization voided') },
    });
    const { service, emitted, logged } = createService();

    const result = await service.cancelPayment({ data: authorized, context: cancelOfPayment });

    expect({ data: result.data, emitted, logged }).toEqual({
      data: { ...authorized, status: 'VOIDED' },
      emitted: [],
      logged: [],
    });
  });

  it('rethrows a void error when the authorization is not voided and raises a void-failed alarm', async () => {
    mockPayPal({
      ...getOrder(order('COMPLETED', authorizedPayments)),
      ...voidRoute(recordedReply('void-authorization', 'void again')),
      'GET /v2/payments/authorizations/AUTH1': { body: recordedBody('authorize-capture-refund', 'get authorization') },
    });
    const { service, emitted, logged } = createService();

    await expect(service.cancelPayment({ data: authorized, context: cancelOfPayment })).rejects.toThrow(
      'PayPal void failed: 422',
    );
    expect({ emitted, logged }).toEqual({
      emitted: [
        {
          name: 'paypal.alert',
          data: {
            kind: 'void-failed',
            reference: 'payses_1',
            ids: { session_id: 'payses_1', paypal_order_id: 'ORDER1', authorization_id: 'AUTH1', payment_id: 'pay_1' },
            amount: { currency_code: 'EUR', value: '10.50', breakdown: {} },
          },
        },
      ],
      logged: [stringMatching(/^\[paypal\] ALERT void-failed .*"authorization_id":"AUTH1".*void failed: 422/)],
    });
  });

  it('raises the void-failed alarm without an amount when the PayPal order lists no purchase units', async () => {
    mockPayPal({
      ...getOrder((({ purchase_units: _units, ...rest }) => rest)(order('COMPLETED'))),
      ...voidRoute(recordedReply('void-authorization', 'void again')),
      'GET /v2/payments/authorizations/AUTH1': { body: recordedBody('authorize-capture-refund', 'get authorization') },
    });
    const { service, emitted } = createService();

    await expect(service.cancelPayment({ data: authorized, context: cancelOfPayment })).rejects.toThrow(
      'PayPal void failed: 422',
    );
    expect(emitted).toEqual([objectContaining({ data: objectContaining({ kind: 'void-failed', amount: undefined }) })]);
  });

  it('refuses to cancel a captured payment and logs it even when the data holds an authorization id', async () => {
    mockPayPal(getOrder(order('COMPLETED', { ...authorizedPayments, ...capturedPayments })));
    const { service, logged } = createService();

    await expect(service.cancelPayment({ data: authorized, context: cancelOfPayment })).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
    });
    expect(logged).toEqual([stringContaining('[paypal] Cancel refused')]);
  });

  it.each([
    ['a capture', capturedPayments],
    ['a created authorization', authorizedPayments],
  ])(
    'leaves %s alone without an alarm when Medusa undoes an authorization it could not record',
    async (_name, payments) => {
      const calls = mockPayPal({ ...getOrder(order('COMPLETED', payments)), ...voidRoute({ status: 204 }) });
      const { service, logged } = createService();

      const result = await service.cancelPayment({ data: sessionData(), context: {} });

      expect(result).toEqual({ data: sessionData() });
      expect(logged).toEqual([]);
      expect(calls).toEqual([]);
    },
  );
});
