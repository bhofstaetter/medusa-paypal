import { Modules } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import { inMemoryCaching, setup } from '../../../../../workflows/paypal-reconciliation/_testing';
import * as route from '../route';

describe('GET /admin/paypal/status', () => {
  it('answers with the status of the request’s container', async () => {
    const status = { checked_at: '2026-01-10T12:00:00.000Z' };
    const cache = await inMemoryCaching();
    await cache.set({ key: 'paypal:status', data: status, tags: [] });
    const { container, registrations } = setup([], {});
    registrations[Modules.CACHING] = cache;
    const json = vi.fn<(body: object) => void>();

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
    await route.GET({ scope: container } as never, { json } as never);

    expect(json.mock.calls).toStrictEqual([[status]]);
  });

  it('exports only GET and no AUTHENTICATE, so Medusa requires an admin user', () => {
    expect(Object.keys(route)).toStrictEqual(['GET']);
  });
});
