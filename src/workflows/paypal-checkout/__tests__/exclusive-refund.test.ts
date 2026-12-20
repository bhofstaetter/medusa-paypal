import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { refundPaymentExclusively } from '../index';

const lockFree = { execute: async <T>(_keys: string | string[], job: () => Promise<T>) => job() };
const lockTimedOut = {
  execute: async () => {
    throw new MedusaError(MedusaError.Types.CONFLICT, 'Timed-out acquiring lock.');
  },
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

  it('passes on a failure of the lock itself unchanged', async () => {
    const outage = new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'connect ECONNREFUSED 127.0.0.1:6379');
    const lockUnreachable = {
      execute: async () => {
        throw outage;
      },
    };

    await expect(refundPaymentExclusively(lockUnreachable, 'pay_1', async () => 'refunded')).rejects.toBe(outage);
  });
});
