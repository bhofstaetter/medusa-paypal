import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { refundPaymentExclusively } from '../index';

const lockFree = { execute: async <T>(_keys: string | string[], job: () => Promise<T>) => job() };
const lockTimedOut = {
  execute: async () => {
    throw new MedusaError(MedusaError.Types.CONFLICT, 'Timed-out acquiring lock.');
  },
};

// @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:66
const lockAlreadyHeldByPostgres = {
  execute: () => Promise.reject(new Error('"payment-refund:pay_1" is already locked.')),
};

describe('refundPaymentExclusively', () => {
  it('returns the result of the refund', async () => {
    await expect(refundPaymentExclusively(lockFree, 'pay_1', async () => 'refunded')).resolves.toBe('refunded');
  });

  it('passes on an error of the refund unchanged', async () => {
    const refused = new MedusaError(MedusaError.Types.NOT_ALLOWED, 'refused by PayPal');

    await expect(
      refundPaymentExclusively(lockFree, 'pay_1', async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
  });

  it('answers with a conflict that tells how to retry when another refund holds the payment too long', async () => {
    await expect(refundPaymentExclusively(lockTimedOut, 'pay_1', async () => 'refunded')).rejects.toMatchObject({
      type: MedusaError.Types.CONFLICT,
      code: 'payment_refund_busy',
      message:
        'Another refund of payment pay_1 is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key',
    });
  });

  it('answers with the conflict for the text of the Postgres locking provider too, without knowing it', async () => {
    await expect(
      refundPaymentExclusively(lockAlreadyHeldByPostgres, 'pay_1', async () => 'refunded'),
    ).rejects.toMatchObject({
      type: MedusaError.Types.CONFLICT,
      code: 'payment_refund_busy',
    });
  });

  it('passes on an error of the refund even if it looks like a lock text', async () => {
    const refused = new Error('"pay_1" is already locked.');

    await expect(
      refundPaymentExclusively(lockFree, 'pay_1', async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
  });
});
