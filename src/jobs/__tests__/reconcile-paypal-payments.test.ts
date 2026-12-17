/* oxlint-disable @medusajs/scheduled-job-default-export-required, @medusajs/scheduled-job-config-required -- test file, not a job; Medusa skips __tests__ */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configRegistrationOf } from '../../workflows/paypal-checkout/_testing';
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
});
