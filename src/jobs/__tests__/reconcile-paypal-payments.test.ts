/* oxlint-disable @medusajs/scheduled-job-default-export-required, @medusajs/scheduled-job-config-required -- Testdatei, kein Job; Medusa überspringt __tests__ */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NOW, sessionRow, setup } from '../../workflows/paypal-reconciliation/_testing';
import reconcilePayPalPaymentsJob, { config } from '../reconcile-paypal-payments';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('reconcilePayPalPaymentsJob', () => {
  it('is named and runs hourly', () => {
    expect(config).toEqual({ name: 'reconcile-paypal-payments', schedule: '0 * * * *' });
  });

  it('reconciles with the credentials of the environment', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv('PAYPAL_CLIENT_ID', 'id');
    vi.stubEnv('PAYPAL_CLIENT_SECRET', 'secret');
    const { container, queries, requests, fetchStub } = setup([sessionRow()], {
      ORDER1: { id: 'ORDER1', status: 'CREATED' },
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPaymentsJob(container);

    expect([queries.length, requests.map(({ method }) => method)]).toEqual([2, ['POST', 'GET']]);
  });

  it('does nothing without credentials', async () => {
    vi.stubEnv('PAYPAL_CLIENT_ID', '');
    vi.stubEnv('PAYPAL_CLIENT_SECRET', '');
    const { container, queries, requests, fetchStub } = setup([sessionRow()], {});
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPaymentsJob(container);

    expect([queries, requests]).toEqual([[], []]);
  });
});
