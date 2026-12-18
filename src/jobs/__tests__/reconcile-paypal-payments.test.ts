import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
/* oxlint-disable @medusajs/scheduled-job-default-export-required, @medusajs/scheduled-job-config-required -- test file, not a job; Medusa skips __tests__ */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../providers/paypal/_testing';
import { configRegistrationOf } from '../../workflows/paypal-checkout/_testing';
import {
  EMPTY_SEARCH,
  NOW,
  cacheOf,
  emptyHistory,
  lockingOf,
  searchRoute,
  sessionRow,
  setup,
} from '../../workflows/paypal-reconciliation/_testing';
import reconcilePayPalPaymentsJob, { config } from '../reconcile-paypal-payments';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function withCache() {
  const world = setup([], {});
  const cache = cacheOf();
  world.registrations[Modules.CACHE] = cache;
  return { ...world, marked: () => cache.entries.get('paypal:reconciliation:last-run') };
}

describe('reconcilePayPalPaymentsJob', () => {
  it('is named and runs hourly', () => {
    expect(config).toEqual({ name: 'reconcile-paypal-payments', schedule: '0 * * * *' });
  });

  it('reconciles with the PayPal provider of medusa-config.ts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { container, queries, requests, fetchStub } = setup([sessionRow()], {
      ORDER1: { id: 'ORDER1', status: 'CREATED' },
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPaymentsJob(container);

    expect([queries.length, requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`)]).toEqual([
      5,
      [
        'POST /v1/oauth2/token',
        'GET /v1/reporting/transactions',
        'GET /v1/reporting/transactions',
        'GET /v2/checkout/orders/ORDER1',
      ],
    ]);
  });

  it('does nothing without a PayPal provider, even with credentials in the environment', async () => {
    vi.stubEnv('PAYPAL_CLIENT_ID', 'id');
    vi.stubEnv('PAYPAL_CLIENT_SECRET', 'secret');
    const { container, registrations, queries, requests, fetchStub } = setup([sessionRow()], {});
    Object.assign(registrations, configRegistrationOf());
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPaymentsJob(container);

    expect([queries, requests]).toEqual([[], []]);
  });

  describe('marks its last run for the admin status page', () => {
    it('as succeeded, for 7 days', async () => {
      vi.useFakeTimers({ now: NOW });
      const { container, marked } = withCache();
      mockPayPal({ [searchRoute()]: EMPTY_SEARCH, ...emptyHistory });

      await reconcilePayPalPaymentsJob(container);

      expect(marked()).toStrictEqual({ data: { at: '2026-01-10T12:00:00.000Z', succeeded: true }, ttl: 604_800 });
    });

    it('as failed when the run fails, and still fails the job', async () => {
      vi.useFakeTimers({ now: NOW });
      const { container, registrations, marked } = withCache();
      registrations[ContainerRegistrationKeys.QUERY] = { graph: async () => Promise.reject(new Error('db down')) };
      mockPayPal({ [searchRoute()]: EMPTY_SEARCH, ...emptyHistory });

      await expect(reconcilePayPalPaymentsJob(container)).rejects.toThrow('db down');
      expect(marked()).toStrictEqual({ data: { at: '2026-01-10T12:00:00.000Z', succeeded: false }, ttl: 604_800 });
    });

    it('not when the previous run is still going', async () => {
      const { container, registrations, marked } = withCache();
      const locking = lockingOf();
      locking.held.add('paypal-reconciliation');
      registrations[Modules.LOCKING] = locking;

      await reconcilePayPalPaymentsJob(container);

      expect(marked()).toBeUndefined();
    });

    it('and logs when the cache cannot store it, without failing the run', async () => {
      vi.useFakeTimers({ now: NOW });
      const { container, registrations, logs } = setup([], {});
      registrations[Modules.CACHE] = { ...cacheOf(), set: async () => Promise.reject(new Error('redis down')) };
      mockPayPal({ [searchRoute()]: EMPTY_SEARCH, ...emptyHistory });

      await reconcilePayPalPaymentsJob(container);

      expect(logs).toStrictEqual(['warn [paypal] could not store the last reconciliation run: redis down']);
    });

    // medusa-config.ts may disable the cache module (modules: { cache: false }); resolving it then throws
    it('keeps the job’s own error and releases its lock when the cache module is not registered', async () => {
      vi.useFakeTimers({ now: NOW });
      const { container, registrations, logs } = setup([], {});
      const locking = lockingOf();
      registrations[Modules.LOCKING] = locking;
      Object.defineProperty(registrations, Modules.CACHE, {
        get: () => {
          throw new MedusaError(MedusaError.Types.NOT_FOUND, "Could not resolve 'cache'");
        },
      });
      registrations[ContainerRegistrationKeys.QUERY] = { graph: async () => Promise.reject(new Error('db down')) };
      mockPayPal({ [searchRoute()]: EMPTY_SEARCH, ...emptyHistory });

      await expect(reconcilePayPalPaymentsJob(container)).rejects.toThrow('db down');
      expect({ held: [...locking.held], logs }).toStrictEqual({
        held: [],
        logs: ["warn [paypal] could not store the last reconciliation run: Could not resolve 'cache'"],
      });
    });
  });
});
