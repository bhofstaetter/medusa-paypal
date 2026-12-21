import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { recordScenario, settled } from './record';

type Row = {
  transaction_info?: { transaction_event_code?: string; transaction_status?: string; custom_field?: string };
};
type Page = { transaction_details?: Row[]; total_items?: number; total_pages?: number };

const DAY_MS = 24 * 60 * 60 * 1000;
const rfc3339 = (date: Date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

// The account lists every payment of the sandbox, also other apps' ones; keep one row per event code and status, the
// plugin's own (custom_field is a session id) first, so a re-record changes only when PayPal's row vocabulary changes
function onePerKind(body: unknown): unknown {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the answer of GET /v1/reporting/transactions
  const page = body as Page;
  const rows = (page.transaction_details ?? []).toSorted(
    (a, b) =>
      Number(!a.transaction_info?.custom_field?.startsWith('payses_')) -
      Number(!b.transaction_info?.custom_field?.startsWith('payses_')),
  );
  const kept = new Map<string, Row>();
  for (const row of rows) {
    const key = `${row.transaction_info?.transaction_event_code} ${row.transaction_info?.transaction_status}`;
    if (!kept.has(key)) {
      kept.set(key, row);
    }
  }
  const transaction_details = [...kept.values()].toSorted((a, b) =>
    `${a.transaction_info?.transaction_event_code}${a.transaction_info?.transaction_status}`.localeCompare(
      `${b.transaction_info?.transaction_event_code}${b.transaction_info?.transaction_status}`,
    ),
  );
  return { ...page, transaction_details, total_items: transaction_details.length, total_pages: 1 };
}

it('transaction-search', async () => {
  await recordScenario('transaction-search', async ({ client, step }) => {
    // A fixed past window: PayPal keeps 3 years of history, so a re-record reads the same rows and shows only format drift.
    // It holds the sandbox account's test traffic of 2026-12 (captures, authorizations, voids, refunds).
    const end = new Date('2026-12-17T18:00:00Z');
    const window = (start: Date, page: number, until = end) =>
      `/v1/reporting/transactions?${new URLSearchParams({
        start_date: rfc3339(start),
        end_date: rfc3339(until),
        fields: 'transaction_info',
        balance_affecting_records_only: 'N',
        page_size: '500',
      })}&page=${page}`;
    await step(
      'search',
      () =>
        client.request('transaction search', 'GET', window(new Date(end.getTime() - 7 * DAY_MS), 1), {
          schema: z.unknown(),
        }),
      {
        keep: onePerKind,
      },
    );
    await step('search empty', () =>
      client.request('transaction search', 'GET', window(new Date(end.getTime() - 60_000), 1), { schema: z.unknown() }),
    );
    await step('search end before start', () =>
      settled(
        client.request('transaction search', 'GET', window(end, 1, new Date(end.getTime() - DAY_MS)), {
          schema: z.unknown(),
        }),
      ),
    );
    // PayPal indexes hours late: a window that starts now is refused, which is why the status page probes a day back
    await step('search not indexed yet', () => {
      const now = new Date();
      return settled(
        client.request('transaction search', 'GET', window(new Date(now.getTime() - 60_000), 1, now), {
          schema: z.unknown(),
        }),
      );
    });
  });
});
