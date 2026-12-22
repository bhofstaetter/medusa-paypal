import { afterEach, describe, expect, it, vi } from 'vitest';

import { inMemoryLocking } from '../../paypal-reconciliation/_testing';
import { countingLocking } from '../_testing';
import { executeOnce } from '../lib/execute-once';

const later = () => new Promise((resolve) => setTimeout(resolve, 5));

function pendingJob() {
  let finish: (() => void) | undefined;
  const ended = new Promise<string>((resolve) => {
    finish = () => resolve('first');
  });
  return { job: () => ended, finish: () => finish?.() };
}

afterEach(() => vi.useRealTimers());

describe('executeOnce', () => {
  it('keeps the result of a finished job when the lock is lost and nobody gave it a logger', async () => {
    const locking = {
      execute: async <T>(_key: string, job: () => Promise<T>) => {
        await job();
        return Promise.reject(new Error('lease lost'));
      },
    };

    await expect(executeOnce(locking, 'k', () => Promise.resolve('done'), { timeout: 1 })).resolves.toEqual({
      result: 'done',
    });
  });

  it('runs at most 2 jobs of the plugin at once in this process, the others wait their turn', async () => {
    const locking = countingLocking(inMemoryLocking());

    await Promise.all(
      Array.from({ length: 10 }, (_, index) => executeOnce(locking, `k${index}`, later, { timeout: 1 })),
    );

    expect(locking.count.most).toBe(2);
  });

  it('lets a job take a lock inside its own job without waiting for a turn, so no chain waits for itself: 2 chains of an outer and an inner job run at once', async () => {
    const locking = countingLocking(inMemoryLocking());
    const chain = (index: number) =>
      executeOnce(locking, `outer${index}`, () => executeOnce(locking, `inner${index}`, later, { timeout: 1 }), {
        timeout: 1,
      });

    await Promise.all(Array.from({ length: 6 }, (_, index) => chain(index)));

    expect(locking.count.most).toBe(4);
  });

  it('does not count the job of the run, which is limited by its own key: the run and its 2 sessions run at once', async () => {
    const locking = countingLocking(inMemoryLocking());

    await executeOnce(
      locking,
      'run',
      () =>
        Promise.all([
          executeOnce(locking, 'a', later, { timeout: 1 }),
          executeOnce(locking, 'b', later, { timeout: 1 }),
        ]),
      {
        timeout: 1,
        unlimited: true,
      },
    );

    expect(locking.count.most).toBe(3);
  });

  it('asks the locking module for the key with the timeout given', async () => {
    const asked: [string | string[], { timeout?: number } | undefined][] = [];
    const locking = {
      execute: async <T>(key: string | string[], job: () => Promise<T>, args?: { timeout?: number }) => {
        asked.push([key, args]);
        return job();
      },
    };

    await expect(executeOnce(locking, 'k', () => Promise.resolve('done'), { timeout: 7 })).resolves.toEqual({
      result: 'done',
    });

    expect(asked).toEqual([['k', { timeout: 7 }]]);
  });

  it('gives the turn on when a job fails', async () => {
    const locking = countingLocking(inMemoryLocking());
    const failing = () => executeOnce(locking, 'x', () => Promise.reject(new Error('boom')), { timeout: 1 });

    await Promise.all([
      failing().catch(() => undefined),
      failing().catch(() => undefined),
      failing().catch(() => undefined),
    ]);

    await expect(executeOnce(locking, 'y', () => Promise.resolve('ok'), { timeout: 1 })).resolves.toEqual({
      result: 'ok',
    });
  });

  // Medusa's Postgres provider returns the connection of a refused execute to the pool while it still waits for the lock
  describe('for a key that a job of this process holds', () => {
    it('answers busy after the timeout, warns and never asks the locking provider', async () => {
      vi.useFakeTimers();
      const locking = countingLocking(inMemoryLocking());
      const warnings: string[] = [];
      const first = pendingJob();
      const holder = executeOnce(locking, 'k', first.job, { timeout: 1 });
      const answers: unknown[] = [];

      const second = executeOnce(locking, 'k', () => Promise.resolve('second'), {
        timeout: 1,
        logger: { warn: (message) => void warnings.push(message) },
      }).then((answer) => answers.push(answer));
      await vi.advanceTimersByTimeAsync(999);
      const answeredEarly = answers.length;
      await vi.advanceTimersByTimeAsync(1);
      first.finish();
      await second;

      expect({ answeredEarly, answers, warnings, most: locking.count.most, first: await holder }).toEqual({
        answeredEarly: 0,
        answers: [{ busy: new Error('Another job of this process holds the lock or waits for it.') }],
        warnings: ['[paypal] lock k not acquired: Error: Another job of this process holds the lock or waits for it.'],
        most: 1,
        first: { result: 'first' },
      });
    });

    it('runs the waiting jobs one after the other once it is free, with the rest of their timeout, and leaves no timer', async () => {
      vi.useFakeTimers();
      const asked: unknown[] = [];
      const locking = countingLocking({
        execute: async <T>(_key: string | string[], job: () => Promise<T>, args?: { timeout?: number }) => {
          asked.push(args?.timeout);
          return job();
        },
      });
      const first = pendingJob();
      const holder = executeOnce(locking, 'k', first.job, { timeout: 30, unlimited: true });
      const waiting = ['second', 'third'].map((name) =>
        executeOnce(locking, 'k', () => Promise.resolve(name), { timeout: 30, unlimited: true }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      first.finish();

      const results = await Promise.all([holder, ...waiting]);

      expect({ results, asked, most: locking.count.most, timers: vi.getTimerCount() }).toEqual({
        results: [{ result: 'first' }, { result: 'second' }, { result: 'third' }],
        asked: [30, 20, 20],
        most: 1,
        timers: 0,
      });
    });

    it('runs the waiting job after the holder failed, and only the holder gets the error', async () => {
      const locking = countingLocking(inMemoryLocking());
      const first = pendingJob();
      const boom = new Error('boom');
      const failing = () => first.job().then(() => Promise.reject(boom));
      const holder = executeOnce(locking, 'k', failing, { timeout: 1 }).catch((error: unknown) => error);
      const second = executeOnce(locking, 'k', () => Promise.resolve('second'), { timeout: 1 });
      first.finish();

      expect({ holder: await holder, second: await second, most: locking.count.most }).toEqual({
        holder: boom,
        second: { result: 'second' },
        most: 1,
      });
    });

    it('lets a job inside a chain wait for it too: the refund booking of a session after an admin refund', async () => {
      const locking = countingLocking(inMemoryLocking());
      const first = pendingJob();
      const adminRefund = executeOnce(locking, 'refund', first.job, { timeout: 1, unlimited: true });
      const session = executeOnce(
        locking,
        'session',
        () => {
          const booking = executeOnce(locking, 'refund', () => Promise.resolve('booked'), { timeout: 1 });
          first.finish();
          return booking;
        },
        { timeout: 1 },
      );

      expect({ adminRefund: await adminRefund, session: await session, most: locking.count.most }).toEqual({
        adminRefund: { result: 'first' },
        session: { result: { result: 'booked' } },
        most: 2,
      });
    });
  });
});
