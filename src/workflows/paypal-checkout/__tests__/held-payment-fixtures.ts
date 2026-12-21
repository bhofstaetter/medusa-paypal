import type { RemoteQueryFunction } from '@medusajs/framework/types';

export type Session = {
  id?: string;
  provider_id: string;
  status: string;
  amount?: number;
  currency_code?: string;
  data: Record<string, unknown>;
};

export function queryOf(rows: Record<string, unknown[]>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stub füllt nur graph, das die Funktion nutzt
  return {
    graph: ({ entity, filters }: { entity: string; filters?: object }) =>
      Promise.resolve({ data: rows[`${entity} ${JSON.stringify(filters)}`] ?? rows[entity] ?? [] }),
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

export const session = (overrides: Partial<Session> = {}): Session => ({
  provider_id: 'pp_paypal_paypal',
  status: 'pending',
  data: { paypal_order_id: 'ORDER1', status: 'COMPLETED' },
  ...overrides,
});
