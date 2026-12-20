import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import { refundPaymentExclusively } from '../index';

const lockFree = { execute: async <T>(_keys: string | string[], job: () => Promise<T>) => job() };
// @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:123 (execute); acquire says other things
const lockTimedOut = { execute: () => Promise.reject(new Error('Timed-out acquiring lock.')) };

describe('refundPaymentExclusively', () => {
  it('returns the result of the refund', async () => {
    await expect(refundPaymentExclusively(lockFree, 'pay_1', async () => 'refunded')).resolves.toBe('refunded');
  });

  it('passes on an error of the refund unchanged, even if it looks like a lock text', async () => {
    const refused = new Error('"pay_1" is already locked.');

    await expect(refundPaymentExclusively(lockFree, 'pay_1', () => Promise.reject(refused))).rejects.toBe(refused);
  });

  it('answers with a conflict that tells how to retry when the refund was not started, whatever the lock says', async () => {
    await expect(refundPaymentExclusively(lockTimedOut, 'pay_1', async () => 'refunded')).rejects.toMatchObject({
      type: MedusaError.Types.CONFLICT,
      code: 'payment_refund_busy',
      message:
        'Another refund of payment pay_1 is still running, this refund was not started; wait until it is done, check the refunds of the payment, then retry with the same idempotency key',
    });
  });

  it('keeps the error of the lock as cause and logs it once, so an outage stays visible', async () => {
    const outage = new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'connect ECONNREFUSED 127.0.0.1:6379');
    const warn = vi.fn<(message: string) => void>();

    const refused = await refundPaymentExclusively(
      { execute: () => Promise.reject(outage) },
      'pay_1',
      async () => 'refunded',
      { warn },
    ).catch((error: unknown) => error);

    expect(refused).toMatchObject({ code: 'payment_refund_busy', cause: outage });
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock payment-refund:pay_1 not acquired: Error: connect ECONNREFUSED 127.0.0.1:6379'],
    ]);
  });

  it('keeps the result of a finished refund when the lock cannot be released, and logs it', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = {
      execute: async <T>(_keys: string | string[], job: () => Promise<T>) => {
        await job();
        return Promise.reject(new Error('ECONNREFUSED'));
      },
    };

    await expect(refundPaymentExclusively(locking, 'pay_1', async () => 'refunded', { warn })).resolves.toBe(
      'refunded',
    );
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock payment-refund:pay_1 could not be released after the refund: Error: ECONNREFUSED'],
    ]);
  });
});
