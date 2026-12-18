import { describe, expect, it, vi } from 'vitest';

import * as route from '../route';

const status = vi.hoisted(() => ({ checked_at: '2026-01-10T12:00:00.000Z' }));
const scopes = vi.hoisted((): unknown[] => []);

vi.mock('../../../../../workflows/paypal-reconciliation', () => ({
  payPalStatusOf: async (scope: unknown) => {
    scopes.push(scope);
    return status;
  },
}));

describe('GET /admin/paypal/status', () => {
  it('answers with the status of the request’s container', async () => {
    const json = vi.fn<(body: object) => void>();
    const scope = { resolve: () => undefined };

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
    await route.GET({ scope } as never, { json } as never);

    expect({ scopes, body: json.mock.calls }).toStrictEqual({ scopes: [scope], body: [[status]] });
  });

  // Medusa authenticates every /admin route unless it exports AUTHENTICATE (framework http/routes-loader.js)
  it('exports only GET, so Medusa requires an admin user', () => {
    expect(Object.keys(route)).toStrictEqual(['GET']);
  });
});
