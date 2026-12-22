import { createRequire } from 'node:module';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { inMemoryLocking } from '../../paypal-reconciliation/_testing';
import { countingLocking } from '../_testing';
import { executeOnce, refundPaymentExclusively } from '../index';

const lockFree = { execute: async <T>(_keys: string | string[], job: () => Promise<T>) => job() };
// @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:123 (execute); acquire says other things
const lockTimedOut = { execute: () => Promise.reject(new Error('Timed-out acquiring lock.')) };

afterEach(() => vi.useRealTimers());

describe('refundPaymentExclusively', () => {
  it('does not start the refund while another refund of the payment holds the lock (real in-memory locking provider)', async () => {
    vi.useFakeTimers();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the provider class of Medusa has no public export
    const { InMemoryLockingProvider } = createRequire(join(process.cwd(), 'package.json'))(
      '@medusajs/locking/dist/providers/in-memory',
    ) as {
      InMemoryLockingProvider: new () => {
        execute: <T>(keys: string, job: () => Promise<T>, args: { timeout: number }) => Promise<T>;
      };
    };
    const locking = new InMemoryLockingProvider();
    let finishOther: (() => void) | undefined;
    const other = locking.execute('payment-refund:pay_1', () => new Promise<void>((done) => (finishOther = done)), {
      timeout: 1,
    });
    const refund = vi.fn<() => Promise<string>>(() => Promise.resolve('refunded'));

    const second = refundPaymentExclusively(locking, 'pay_1', refund).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    const refused = await second;
    finishOther?.();
    await other;

    expect(refused).toMatchObject({ code: 'payment_refund_busy' });
    expect(refund.mock.calls.length).toBe(0);
  });

  it('refuses a second refund of the payment in the same process after 30 s without asking the locking provider', async () => {
    vi.useFakeTimers();
    const locking = countingLocking(inMemoryLocking());
    let finishFirst: ((result: string) => void) | undefined;
    const firstRefund = new Promise<string>((done) => (finishFirst = done));
    const first = refundPaymentExclusively(locking, 'pay_1', () => firstRefund);
    const refunded: string[] = [];

    const answers: unknown[] = [];
    const second = refundPaymentExclusively(locking, 'pay_1', () => Promise.resolve(refunded.push('second'))).catch(
      (error: unknown) => answers.push(error),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    const answeredEarly = answers.length;
    await vi.advanceTimersByTimeAsync(1);
    await second;
    finishFirst?.('first');

    expect({ answeredEarly, first: await first, most: locking.count.most, refunded }).toEqual({
      answeredEarly: 0,
      first: 'first',
      most: 1,
      refunded: [],
    });
    expect(answers).toMatchObject([{ type: MedusaError.Types.CONFLICT, code: 'payment_refund_busy' }]);
  });

  it('returns the result of the refund', async () => {
    await expect(refundPaymentExclusively(lockFree, 'pay_1', () => Promise.resolve('refunded'))).resolves.toBe(
      'refunded',
    );
  });

  it('passes on an error of the refund unchanged, even if it looks like a lock text', async () => {
    const refused = new Error('"pay_1" is already locked.');

    await expect(refundPaymentExclusively(lockFree, 'pay_1', () => Promise.reject(refused))).rejects.toBe(refused);
  });

  it('answers with a conflict that tells how to retry when the refund was not started, whatever the lock says', async () => {
    await expect(
      refundPaymentExclusively(lockTimedOut, 'pay_1', () => Promise.resolve('refunded')),
    ).rejects.toMatchObject({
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
      () => Promise.resolve('refunded'),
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

    await expect(refundPaymentExclusively(locking, 'pay_1', () => Promise.resolve('refunded'), { warn })).resolves.toBe(
      'refunded',
    );
    expect(warn.mock.calls).toEqual([
      ['[paypal] lock payment-refund:pay_1 was lost or could not be released after the job: Error: ECONNREFUSED'],
    ]);
  });

  it('reaches its lock at once while two chains of other locked jobs hold every turn, as the 30 s refund budget demands', async () => {
    const executed: string[] = [];
    const locking = {
      execute: async <T>(key: string, job: () => Promise<T>) => {
        executed.push(key);
        return job();
      },
    };
    let finishSessions: (() => void) | undefined;
    const sessionsRunning = new Promise<void>((resolve) => (finishSessions = resolve));
    const sessions = ['session_1', 'session_2'].map((key) =>
      executeOnce(locking, key, () => sessionsRunning, { timeout: 1 }),
    );
    await Promise.resolve();
    const refund = vi.fn<() => Promise<string>>(() => Promise.resolve('refunded'));

    const refunded = await refundPaymentExclusively(locking, 'pay_1', refund);
    finishSessions?.();
    await Promise.all(sessions);

    expect({ refunded, executed }).toEqual({
      refunded: 'refunded',
      executed: ['session_1', 'session_2', 'payment-refund:pay_1'],
    });
  });
});
