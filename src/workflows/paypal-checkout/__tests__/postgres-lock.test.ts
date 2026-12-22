import type { ILockingModule } from '@medusajs/framework/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { objectContaining } from '../../../providers/paypal/_testing';
import { executeOnce } from '../lib/execute-once';

type Transaction = { execute: (sql: string, parameters: unknown[]) => Promise<unknown> };

const HELD_BY_ANOTHER_PROCESS = 7;

function lockingOnPostgres(heldElsewhere: Set<number>, identifier = 'locking-postgres') {
  const connections = { open: 0, statements: [] as string[], commitFails: false };
  class Provider {
    static identifier = identifier;
    hashStringToInt = (key: string) => key.length;
    getManager = () => ({
      transactional: async (work: (transaction: Transaction) => Promise<unknown>) => {
        connections.open += 1;
        const execute = (sql: string, [id]: unknown[]) => {
          connections.statements.push(sql);
          return Promise.resolve([{ locked: !heldElsewhere.has(Number(id)) }]);
        };
        const result = await work({ execute }).finally(() => (connections.open -= 1));
        return connections.commitFails ? Promise.reject(new Error('connection lost')) : result;
      },
    });
  }
  const asked: string[] = [];
  const provider = new Provider();
  const locking: Pick<ILockingModule, 'execute'> & object = Object.assign(
    {
      execute: <T>(key: string | string[], job: () => Promise<T>) => {
        asked.push(String(key));
        return job();
      },
    },
    {
      defaultProviderId: 'the-default',
      providerService_: {
        registered: { 'the-default': provider },
        retrieveProviderRegistration(this: { registered: Record<string, unknown> }, id: string) {
          return this.registered[id];
        },
      },
    },
  );
  return { locking, connections, asked };
}

describe("executeOnce on Medusa's Postgres locking provider", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs the job in a transaction that holds the lock of the key, without the execute of the provider', async () => {
    const { locking, connections, asked } = lockingOnPostgres(new Set());

    const done = await executeOnce(locking, 'refund', () => Promise.resolve(connections.open), { timeout: 1 });

    expect({ done, open: connections.open, statements: connections.statements, asked }).toEqual({
      done: { result: 1 },
      open: 0,
      statements: ['SELECT pg_try_advisory_xact_lock(?) AS locked'],
      asked: [],
    });
  });

  it('answers busy after the timeout while another process holds the lock and holds no connection meanwhile', async () => {
    const { locking, connections } = lockingOnPostgres(new Set([HELD_BY_ANOTHER_PROCESS]));
    const answers: unknown[] = [];

    void executeOnce(locking, 'refunds', () => Promise.resolve('ran'), { timeout: 1 }).then((answer) =>
      answers.push(answer),
    );
    await vi.advanceTimersByTimeAsync(999);
    const whileWaiting = { answers: [...answers], open: connections.open };
    await vi.advanceTimersByTimeAsync(300);

    expect({ whileWaiting, answers, attempts: connections.statements.length, open: connections.open }).toEqual({
      whileWaiting: { answers: [], open: 0 },
      answers: [{ busy: objectContaining({ message: 'Another process holds the lock.', type: 'conflict' }) }],
      attempts: 5,
      open: 0,
    });
  });

  it('runs the job once the other process is done', async () => {
    const heldElsewhere = new Set([HELD_BY_ANOTHER_PROCESS]);
    const { locking } = lockingOnPostgres(heldElsewhere);

    const waiting = executeOnce(locking, 'refunds', () => Promise.resolve('ran'), { timeout: 30 });
    await vi.advanceTimersByTimeAsync(20_000);
    heldElsewhere.clear();
    await vi.advanceTimersByTimeAsync(300);

    await expect(waiting).resolves.toEqual({ result: 'ran' });
  });

  it('passes the error of the job on, and keeps its result when only the commit fails', async () => {
    const { locking, connections } = lockingOnPostgres(new Set());
    const boom = new Error('boom');

    const failed = await executeOnce(locking, 'k', () => Promise.reject(boom), { timeout: 1 }).catch(
      (error: unknown) => error,
    );
    connections.commitFails = true;

    expect(failed).toBe(boom);
    await expect(executeOnce(locking, 'k', () => Promise.resolve('done'), { timeout: 1 })).resolves.toEqual({
      result: 'done',
    });
  });

  it('leaves every other provider to its own execute', async () => {
    const { locking, connections, asked } = lockingOnPostgres(new Set(), 'locking-redis');

    await executeOnce(locking, 'k', () => Promise.resolve('done'), { timeout: 1 });

    expect({ asked, statements: connections.statements }).toEqual({ asked: ['k'], statements: [] });
  });
});
