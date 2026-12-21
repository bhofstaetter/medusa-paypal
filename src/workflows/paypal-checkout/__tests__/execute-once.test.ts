import { describe, expect, it } from 'vitest';

import { executeOnce } from '../lib/execute-once';

// A locking module that counts the jobs running at once, as the pinned connections of the Postgres provider
function countingLocking() {
  const count = { running: 0, most: 0 };
  return {
    count,
    execute: async <T>(_key: string, job: () => Promise<T>) => {
      count.running++;
      count.most = Math.max(count.most, count.running);
      try {
        return await job();
      } finally {
        count.running--;
      }
    },
  };
}

const later = () => new Promise((resolve) => setTimeout(resolve, 5));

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
    const locking = countingLocking();

    await Promise.all(
      Array.from({ length: 10 }, (_, index) => executeOnce(locking, `k${index}`, later, { timeout: 1 })),
    );

    expect(locking.count.most).toBe(2);
  });

  it('lets a job take a lock inside its own job without waiting for a turn, so no chain waits for itself', async () => {
    const locking = countingLocking();
    const chain = (index: number) =>
      executeOnce(locking, `outer${index}`, () => executeOnce(locking, `inner${index}`, later, { timeout: 1 }), {
        timeout: 1,
      });

    await Promise.all(Array.from({ length: 6 }, (_, index) => chain(index)));

    // 2 chains of an outer and an inner job
    expect(locking.count.most).toBe(4);
  });

  it('does not count the job of the run, which is limited by its own key', async () => {
    const locking = countingLocking();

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

    // the run and its 2 sessions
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
    const locking = countingLocking();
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
});
