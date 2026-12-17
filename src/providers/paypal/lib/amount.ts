import type { BigNumberInput } from '@medusajs/framework/types';
import { BigNumber, MedusaError } from '@medusajs/framework/utils';

// bignumber.js ROUND_HALF_UP; the library is not a direct dependency
const ROUND_HALF_UP = 4;

const ZERO_DECIMAL = new Set(['HUF', 'JPY', 'TWD']);
const TWO_DECIMAL = new Set([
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
]);

export function formatAmount(amount: BigNumberInput, currencyCode: string): string {
  const code = currencyCode.toUpperCase();
  if (!ZERO_DECIMAL.has(code) && !TWO_DECIMAL.has(code)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal does not support currency "${currencyCode}"`);
  }
  const value = new BigNumber(amount).bigNumber;
  if (!value?.isFinite() || value.isNegative()) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal amount is not a positive number');
  }
  return value.toFixed(ZERO_DECIMAL.has(code) ? 0 : 2, ROUND_HALF_UP);
}
