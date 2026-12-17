import { afterEach, describe, expect, it, vi } from 'vitest';

import { recordedSearchPage } from '../../../providers/paypal/__tests__/recorded';
import { transactionOf } from '../../../providers/paypal/__tests__/unrecordable';
import { specViolations } from '../../../providers/paypal/_testing';
import { NOW, setup } from '../_testing';
import { reconcilePayPalPayments } from '../index';

vi.mock('@medusajs/medusa/core-flows', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refundPaymentWorkflow: () => ({ run: async () => ({}) }),
}));

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// 50,000 PayPal orders a month: 300,000 captured payments in 180 days, one every 51.84 seconds
const PAID = 300_000;
const SPACING_MS = (180 * DAY_MS) / PAID;
const CHANGED = 20;
const LATENCY_MS = 5;

type Row = Record<string, unknown>;
const capturedOrder = { order: { id: 'order_1', transactions: [{ reference: 'capture', reference_id: 'capt_1' }] } };
const noOrder = { order: null };
const none: never[] = [];

function shop() {
  const rows: Row[] = [];
  for (let index = 0; index < PAID; index++) {
    const createdAt = new Date(NOW.getTime() - (index + 0.5) * SPACING_MS);
    rows.push({
      id: `payses_p${index}`,
      created_at: createdAt,
      status: 'authorized',
      data: { paypal_order_id: `P${index}` },
      payment: {
        id: `pay_${index}`,
        created_at: createdAt,
        currency_code: 'eur',
        captured_at: createdAt,
        canceled_at: null,
        captures: [{ id: 'capt_1', created_at: createdAt }],
        refunds: none,
      },
      payment_collection: capturedOrder,
    });
  }
  // As many abandoned checkouts as orders; only those of the last 7 days still matter
  for (let index = 0; index < (7 * DAY_MS) / SPACING_MS; index++) {
    rows.push({
      id: `payses_a${index}`,
      created_at: new Date(NOW.getTime() - (index + 0.25) * SPACING_MS),
      status: 'pending',
      data: { paypal_order_id: `A${index}` },
      payment: null,
      payment_collection: noOrder,
    });
  }
  return rows;
}

// Recorded once: a row is copied per listed transaction, there are hundreds of thousands
const CAPTURE = transactionOf('T0006', 'S');
const REFUND = transactionOf('T1107', 'S');
const info = (recorded: Record<string, unknown>, overrides: Record<string, unknown>) => ({
  transaction_info: {
    ...recorded,
    transaction_amount: { currency_code: 'EUR', value: '10.00' },
    ...overrides,
  },
});

// Refunds made in PayPal in the last 24 hours, on payments no other window reads
const REFUNDED = new Map(
  Array.from({ length: CHANGED }, (_, index) => [`payses_p${100_000 + index * 7919}`, `REFUND${index}`]),
);
const REFUND_TIME = new Date(NOW.getTime() - 2 * HOUR_MS).toISOString();

// What PayPal lists for a window: a capture per order at its time, and the refunds
function transactionsOf(start: Date, end: Date) {
  const first = Math.max(0, Math.ceil((NOW.getTime() - end.getTime()) / SPACING_MS - 0.5));
  const last = Math.min(PAID - 1, Math.floor((NOW.getTime() - start.getTime()) / SPACING_MS - 0.5));
  const captures = Array.from({ length: Math.max(0, last - first + 1) }, (_, offset) => {
    const index = first + offset;
    const time = new Date(NOW.getTime() - (index + 0.5) * SPACING_MS).toISOString();
    return info(CAPTURE, {
      transaction_id: `CAPTURE${index}`,
      custom_field: `payses_p${index}`,
      transaction_initiation_date: time,
      transaction_updated_date: time,
    });
  });
  const refunds = REFUND_TIME >= start.toISOString() && REFUND_TIME < end.toISOString() ? [...REFUNDED] : [];
  return [
    ...captures,
    ...refunds.map(([session, refund]) =>
      info(REFUND, {
        transaction_id: refund,
        custom_field: session,
        transaction_initiation_date: REFUND_TIME,
        transaction_updated_date: REFUND_TIME,
      }),
    ),
  ];
}

const money = { currency_code: 'EUR', value: '10.00' };

function paypalOrderOf(id: string) {
  if (id.startsWith('A')) {
    return { id, status: 'CREATED', purchase_units: [{ payments: {} }] };
  }
  const refund = REFUNDED.get(`payses_p${id.slice(1)}`);
  const status = refund ? 'PARTIALLY_REFUNDED' : 'COMPLETED';
  const refunds = refund ? [{ id: refund, status: 'COMPLETED', amount: { currency_code: 'EUR', value: '2.00' } }] : [];
  return {
    id,
    status: 'COMPLETED',
    purchase_units: [{ payments: { captures: [{ id: 'CAP1', status, amount: money }], refunds } }],
  };
}

describe('reconciliation of a shop with 50,000 PayPal orders a month', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads PayPal a few thousand times at most, 8 at a time, and records the refunds made in PayPal', async () => {
    const world = setup(shop(), {});
    const counts: Record<string, number> = {};
    const violations: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      if (pathname === '/v1/oauth2/token') {
        return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }));
      }
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
      inFlight--;
      const params = new URLSearchParams(search);
      const page = Number(params.get('page'));
      const listed = pathname.startsWith('/v1/reporting/transactions')
        ? transactionsOf(new Date(params.get('start_date') ?? ''), new Date(params.get('end_date') ?? ''))
        : [];
      const reply = pathname.startsWith('/v1/reporting/transactions')
        ? recordedSearchPage(listed.slice((page - 1) * 500, page * 500), page, Math.ceil(listed.length / 500))
        : paypalOrderOf(pathname.split('/').at(-1) ?? '');
      const operation = pathname.startsWith('/v1/reporting') ? 'transaction search' : 'get order';
      counts[operation] = (counts[operation] ?? 0) + 1;
      violations.push(
        ...specViolations({
          method: init.method ?? 'GET',
          path: `${pathname}${search}`,
          body: undefined,
          status: 200,
          reply,
        }),
      );
      return new Response(JSON.stringify(reply));
    });

    const started = performance.now();
    await reconcilePayPalPayments(world.container, {}, NOW);
    const seconds = (performance.now() - started) / 1000;

    const recorded = world.logs.filter((line) => line.includes('recorded PayPal refund'));
    console.info(
      `scale: ${JSON.stringify(counts)}, ${maxInFlight} in flight, ${seconds.toFixed(1)} s at ${LATENCY_MS} ms`,
    );
    expect({
      violations: violations.slice(0, 3),
      recorded: recorded.length,
      maxInFlight,
      errors: world.logs.filter((line) => line.startsWith('error')),
    }).toEqual({
      violations: [],
      recorded: CHANGED,
      maxInFlight: 8,
      errors: [],
    });
    // Transaction Search: 24 pages of the last 7 days (11,667 captures and the refunds), 25 of the history slice
    // (12,500 captures); orders: 833 sessions of the last 6 hours, 1,805 of this hour of the week, the 20 refunded twice
    expect(counts).toEqual({ 'transaction search': 49, 'get order': 2678 });
  }, 120_000);
});
