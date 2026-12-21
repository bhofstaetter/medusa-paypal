import { Modules } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import { cacheOf, setup } from '../../../../../workflows/paypal-reconciliation/_testing';
import * as route from '../route';

describe('GET /admin/paypal/status', () => {
  it('answers with the status of the request’s container', async () => {
    const status = { checked_at: '2026-01-10T12:00:00.000Z' };
    const cache = cacheOf();
    await cache.set({ key: 'paypal:status', data: status });
    const { container, registrations } = setup([], {});
    registrations[Modules.CACHING] = cache;
    const json = vi.fn<(body: object) => void>();

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
    await route.GET({ scope: container } as never, { json } as never);

    expect(json.mock.calls).toStrictEqual([[status]]);
  });

  // Medusa authenticates every /admin route unless it exports AUTHENTICATE (framework http/routes-loader.js)
  it('exports only GET, so Medusa requires an admin user', () => {
    expect(Object.keys(route)).toStrictEqual(['GET']);
  });
});
