import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { capturedOrderRoute, createService, mockPayPal, sessionData } from '../_testing';
import { sentField } from './sent';

afterEach(() => vi.unstubAllGlobals());

const TWO_DECIMAL = [
  'AUD',
  'BRL',
  'CAD',
  'CNY',
  'CZK',
  'DKK',
  'EUR',
  'HKD',
  'ILS',
  'MYR',
  'MXN',
  'NZD',
  'NOK',
  'PHP',
  'PLN',
  'GBP',
  'SGD',
  'SEK',
  'CHF',
  'THB',
  'USD',
];
const ZERO_DECIMAL = ['HUF', 'JPY', 'TWD'];

async function refundedValue(currencyCode: string, amount: number) {
  const calls = mockPayPal({
    ...capturedOrderRoute(),
    'POST /v2/payments/captures/CAP1/refund': { body: { id: 'REF1', status: 'COMPLETED' } },
  });
  const { service } = createService();
  await service.refundPayment({
    amount,
    data: sessionData({ capture_id: 'CAP1', currency_code: currencyCode }),
    context: { idempotency_key: 'k1' },
  });
  return sentField(
    calls.find((call) => call.method === 'POST'),
    'amount',
  );
}

describe('refund amounts per currency', () => {
  it.each(TWO_DECIMAL)('formats %s with two decimals', async (code) => {
    expect(await refundedValue(code, 5.005)).toEqual({ value: '5.01', currency_code: code });
  });

  it.each(ZERO_DECIMAL)('formats %s without decimals', async (code) => {
    expect(await refundedValue(code, 1234.5)).toEqual({ value: '1235', currency_code: code });
  });

  it('refuses a currency PayPal does not support', async () => {
    mockPayPal({});
    const { service } = createService();

    await expect(
      service.refundPayment({
        amount: 5,
        data: sessionData({ capture_id: 'CAP1', currency_code: 'XYZ' }),
        context: { idempotency_key: 'k1' },
      }),
    ).rejects.toMatchObject({
      type: MedusaError.Types.INVALID_DATA,
      message: 'PayPal does not support currency "XYZ"',
    });
  });

  it('refuses an amount that is not a number', async () => {
    mockPayPal({});
    const { service } = createService();

    await expect(
      service.refundPayment({
        amount: Number.NaN,
        data: sessionData({ capture_id: 'CAP1' }),
        context: { idempotency_key: 'k1' },
      }),
    ).rejects.toThrow('Invalid BigNumber value');
  });

  it.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5])(
    'refuses the amount %s without contacting PayPal',
    async (amount) => {
      const calls = mockPayPal({});
      const { service } = createService();

      await expect(
        service.refundPayment({
          amount,
          data: sessionData({ capture_id: 'CAP1' }),
          context: { idempotency_key: 'k1' },
        }),
      ).rejects.toMatchObject({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal amount is not a positive number',
      });
      expect(calls).toEqual([]);
    },
  );
});
