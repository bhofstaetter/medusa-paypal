import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import {
  recordedReply,
  recordedSearchPage,
  TRANSACTION_SEARCH_NOT_PERMITTED,
  authorizationOf,
  brokenAt,
  transactionOf,
  mockPayPal as mockRoutes,
} from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import {
  EMPTY_SEARCH,
  cacheOf,
  capture,
  emptyHistory,
  eventBusOf,
  graphOf,
  historyRoute,
  inMemoryLocking,
  paypalOrder,
  searchRoute,
} from '../_testing';
import type { Event } from '../_testing';
import { reconcilePayPalPayments } from '../index';

const NOW = new Date('2026-01-10T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();
const SESSION = 'payses_01HZ0000000000000000000001';
const OTHER_SESSION = 'payses_01HZ0000000000000000000002';
const ENV = {};
const invalidRequest = recordedReply('transaction-search', 'search end before start');

// Rows without paypal_reference_id unless a test gives one: the plugin falls back to it when a row has no session id
const transaction = (code = 'T1300', status = 'S', info: Record<string, unknown> = {}) => ({
  transaction_info: {
    ...transactionOf(code, status),
    transaction_id: 'TX1',
    paypal_reference_id: undefined,
    transaction_initiation_date: hoursAgo(3),
    transaction_amount: { currency_code: 'EUR', value: '10.50' },
    custom_field: SESSION,
    ...info,
  },
});
const page = (transactions: { transaction_info: object }[], number = 1, totalPages = 1) => ({
  body: recordedSearchPage(transactions, number, totalPages),
});
const paypalOrderRoute = (payments: Parameters<typeof paypalOrder>[0]) => {
  const order = paypalOrder(payments);
  return {
    'GET /v2/checkout/orders/ORDER1': {
      body: { ...order, purchase_units: [{ ...order.purchase_units[0], custom_id: SESSION }] },
    },
  };
};
const authorizationStatus = (id: string, status: string) => ({
  [`GET /v2/payments/authorizations/${id}`]: { body: { ...authorizationOf(status), id } },
});

type SessionRow = {
  id: string;
  created_at: string;
  data: object;
  payment: null;
  payment_collection: { id: string; order: { id: string } | null };
};
// Older than every window that reads sessions without Transaction Search
const OLD_SESSION_HOURS = 100 * 24 + 5;
const sessionRow = (id: string, orderId: string | null = null, createdHoursAgo = OLD_SESSION_HOURS): SessionRow => ({
  id,
  created_at: hoursAgo(createdHoursAgo),
  data: { paypal_order_id: 'ORDER1' },
  payment: null,
  payment_collection: { id: 'pay_col_1', order: orderId === null ? null : { id: orderId } },
});

const sessionQueries: unknown[] = [];
let events: Event[] = [];
const alerts = () => events.map(({ data }) => data);

async function run(sessions: SessionRow[], env: Record<string, string> = ENV, lookupError?: unknown) {
  sessionQueries.length = 0;
  events = [];
  const logs: string[] = [];
  const log = (level: string) => (message: string) => {
    logs.push(`${level} ${message}`);
  };
  const graph = graphOf(sessions);
  const failedLookup = vi.fn<() => Promise<never>>().mockRejectedValue(lookupError);
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: {
      graph: async (query: Parameters<typeof graph>[0]) => {
        if (query.filters.id) {
          sessionQueries.push(query.filters);
          if (lookupError !== undefined) {
            return failedLookup();
          }
        }
        return graph(query);
      },
    },
    [ContainerRegistrationKeys.LOGGER]: { info: log('info'), warn: log('warn'), error: log('error') },
    [Modules.PAYMENT]: { cancelPayment: async () => {} },
    [Modules.EVENT_BUS]: eventBusOf(events, undefined),
    [Modules.LOCKING]: inMemoryLocking(),
    [Modules.CACHING]: cacheOf(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container fills only resolve
  const container = { resolve: (key: string) => registrations[key] } as MedusaContainer;
  await reconcilePayPalPayments(container, env, NOW);
  return logs;
}

// Every run also reads the history slice of its hour; empty unless a test gives it rows
const mockPayPal = (routes: Parameters<typeof mockRoutes>[0]) => mockRoutes({ ...emptyHistory, ...routes });
const paths = (calls: { method: string; path: string }[]) => calls.map(({ method, path }) => `${method} ${path}`);

describe('PayPal Transaction Search reconciliation', () => {
  it('reads every page of the last 7 days, then the history slice of this hour', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction('T1300', 'S', { custom_field: 'INVOICE-1' })], 1, 2),
      [searchRoute(2)]: page([transaction('T1300', 'S', { transaction_id: 'TX2' })], 2, 2),
      ...authorizationStatus('TX2', 'CREATED'),
    });

    await run([]);

    expect(paths(calls)).toEqual([
      searchRoute(1),
      searchRoute(2),
      historyRoute(1),
      'GET /v2/payments/authorizations/TX2',
    ]);
  });

  it.each(['T1300', 'T1301'])(
    'reports a %s authorization without a Medusa session and never voids it: it may belong to another shop or app',
    async (code) => {
      const calls = mockPayPal({
        [searchRoute(1)]: page([transaction(code)]),
        ...authorizationStatus('TX1', 'CREATED'),
      });

      const logs = await run([]);

      expect({ posts: paths(calls).filter((call) => call.startsWith('POST')), logs, events: alerts() }).toEqual({
        posts: [],
        logs: [
          `error [paypal] ALERT transaction-search authorization-without-session ${JSON.stringify({
            custom_field: SESSION,
            transaction_id: 'TX1',
            amount: { currency_code: 'EUR', value: '10.50' },
          })}`,
        ],
        events: [
          {
            kind: 'authorization-without-session',
            reference: 'TX1',
            ids: { transaction_id: 'TX1', custom_field: SESSION },
            amount: { currency_code: 'EUR', value: '10.50' },
          },
        ],
      });
    },
  );

  it('reports an authorization found in the history slice too', async () => {
    mockPayPal({
      [searchRoute(1)]: EMPTY_SEARCH,
      [historyRoute(1)]: page([transaction('T1300', 'S', { transaction_initiation_date: hoursAgo(60 * 24) })]),
      ...authorizationStatus('TX1', 'CREATED'),
    });

    expect(await run([])).toEqual([expect.stringContaining('ALERT transaction-search authorization-without-session')]);
  });

  it('ignores transactions whose custom_field is no Medusa session id', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([
        transaction('T1300', 'S', { custom_field: 'INVOICE-1' }),
        transaction('T1300', 'S', { custom_field: undefined }),
        transaction('T0006', 'S', { custom_field: 'ORDER-7' }),
      ]),
    });

    const logs = await run([]);

    expect({ calls: paths(calls), logs }).toEqual({
      calls: [searchRoute(1), historyRoute(1)],
      logs: [],
    });
  });

  it('leaves an authorization younger than one hour alone', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction('T1300', 'S', { transaction_initiation_date: hoursAgo(0.5) })]),
    });

    await run([]);

    expect(calls).toHaveLength(2);
  });

  it('reads the PayPal order of an existing session', async () => {
    const calls = mockPayPal({ [searchRoute(1)]: page([transaction()]), ...paypalOrderRoute({}) });

    await run([sessionRow(SESSION)]);

    expect(paths(calls)).toEqual([searchRoute(1), historyRoute(1), 'GET /v2/checkout/orders/ORDER1']);
  });

  it.each(['VOIDED', 'CAPTURED'])('does not report an authorization PayPal shows as %s', async (status) => {
    const calls = mockPayPal({ [searchRoute(1)]: page([transaction()]), ...authorizationStatus('TX1', status) });

    const logs = await run([]);

    expect({ posts: paths(calls).filter((call) => call.startsWith('POST')), logs }).toEqual({ posts: [], logs: [] });
  });

  it.each(['S', 'P'])('reports a capture with status %s without a Medusa session', async (status) => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction('T0006', status, { paypal_reference_id: 'ORDER9', paypal_reference_id_type: 'ODR' }),
      ]),
    });

    const logs = await run([]);

    expect(logs).toEqual([
      `error [paypal] ALERT transaction-search capture-without-session ${JSON.stringify({
        custom_field: SESSION,
        transaction_id: 'TX1',
        paypal_reference_id: 'ORDER9',
        amount: { currency_code: 'EUR', value: '10.50' },
      })}`,
    ]);
  });

  it('reads the PayPal order of a capture of an existing session without an order and alerts it there', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction('T0006')]),
      ...paypalOrderRoute({ captures: [capture('COMPLETED', undefined, 3)] }),
    });

    const logs = await run([sessionRow(SESSION)]);

    expect({ calls: paths(calls), logs }).toEqual({
      calls: [searchRoute(1), historyRoute(1), 'GET /v2/checkout/orders/ORDER1', 'GET /v2/checkout/orders/ORDER1'],
      logs: [expect.stringContaining('ALERT reconciliation capture-without-order')],
    });
  });

  it('ignores a denied capture and unrelated event codes', async () => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction('T0006', 'D'),
        transaction('T1107', 'S', { custom_field: OTHER_SESSION }),
        transaction('T1302', 'V', { custom_field: OTHER_SESSION }),
      ]),
    });

    expect(await run([])).toEqual([]);
  });

  it('alerts loudly, once a day, when the PayPal app may not search transactions, and still reads recent sessions', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: { status: 403, body: TRANSACTION_SEARCH_NOT_PERMITTED },
      ...paypalOrderRoute({}),
    });

    const logs = await run([sessionRow(SESSION, 'order_1', 2)]);

    expect({ calls: paths(calls), logs, events: alerts() }).toEqual({
      calls: [searchRoute(1), 'GET /v2/checkout/orders/ORDER1'],
      logs: [
        'error [paypal] ALERT transaction-search-not-permitted: the PayPal app may not use Transaction Search, which reconciliation requires; enable "Transaction Search" for the REST app in the PayPal developer dashboard. Until then, changes at PayPal whose webhook is lost are found only by the weekly check (PayPal transaction search failed: 403 NOT_AUTHORIZED (debug id debug1))',
      ],
      events: [{ kind: 'transaction-search-not-permitted', reference: '2026-01-10', ids: {} }],
    });
  });

  it('logs other search failures as errors and still reads the history slice', async () => {
    const calls = mockPayPal({ [searchRoute(1)]: invalidRequest });

    const logs = await run([]);

    expect({ calls: paths(calls), logs }).toEqual({
      calls: [searchRoute(1), historyRoute(1)],
      logs: [
        'error [paypal] transaction-search failed for page 1: PayPal transaction search failed: 400 start_date is later than end_date, start_date is later than end_date (debug id debug3)',
      ],
    });
  });

  it('reads the pages after a failed one; the next runs read the failed one again', async () => {
    mockPayPal({
      [searchRoute(1)]: page([transaction('T1300', 'S', { transaction_id: 'TX1' })], 1, 3),
      [searchRoute(2)]: invalidRequest,
      [searchRoute(3)]: page([transaction('T1300', 'S', { transaction_id: 'TX3', custom_field: OTHER_SESSION })], 3, 3),
      ...authorizationStatus('TX1', 'CREATED'),
      ...authorizationStatus('TX3', 'CREATED'),
    });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for page 2: PayPal transaction search failed: 400 start_date is later than end_date, start_date is later than end_date (debug id debug3)',
      expect.stringContaining(`authorization-without-session {"custom_field":"${SESSION}","transaction_id":"TX1"`),
      expect.stringContaining(
        `authorization-without-session {"custom_field":"${OTHER_SESSION}","transaction_id":"TX3"`,
      ),
    ]);
  });

  it('continues with the next authorization when one cannot be read', async () => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction(),
        transaction('T1300', 'S', { transaction_id: 'TX2', custom_field: OTHER_SESSION }),
      ]),
      'GET /v2/payments/authorizations/TX1': recordedReply('order-created', 'get order unknown'),
      ...authorizationStatus('TX2', 'CREATED'),
    });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for transaction TX1: PayPal get authorization failed: 404 INVALID_RESOURCE_ID (debug id debug15)',
      expect.stringContaining(
        `authorization-without-session {"custom_field":"${OTHER_SESSION}","transaction_id":"TX2"`,
      ),
    ]);
  });

  it('ignores a still-set PAYPAL_TRANSACTION_SEARCH and says once per process that it no longer has an effect', async () => {
    mockPayPal({ [searchRoute(1)]: page([transaction()]), ...authorizationStatus('TX1', 'CREATED') });

    const logs = [
      ...(await run([], { PAYPAL_TRANSACTION_SEARCH: 'false' })),
      ...(await run([], { PAYPAL_TRANSACTION_SEARCH: '' })),
    ];

    expect(logs).toEqual([
      'info [paypal] PAYPAL_TRANSACTION_SEARCH no longer has an effect: reconciliation always uses Transaction Search and only reports transactions of unknown payment sessions; remove the variable',
      expect.stringContaining('ALERT transaction-search authorization-without-session'),
      expect.stringContaining('ALERT transaction-search authorization-without-session'),
    ]);
  });
});

describe('PayPal Transaction Search reconciliation details', () => {
  it('logs a failure that is not an Error as unknown', async () => {
    mockPayPal({ [searchRoute(1)]: page([transaction()]) });

    const logs = await run([], ENV, 'offline');

    expect(logs).toEqual(['error [paypal] transaction-search failed: unknown']);
  });

  it('looks up no sessions when no transaction carries a session id', async () => {
    mockPayPal({ [searchRoute(1)]: page([transaction('T1300', 'S', { custom_field: 'INVOICE-1' })]) });

    await run([]);

    expect(sessionQueries).toEqual([]);
  });

  it('looks up every session id once', async () => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction('T1300', 'S', { transaction_id: 'TX1' }),
        transaction('T1300', 'S', { transaction_id: 'TX2' }),
      ]),
    });

    await run([sessionRow(SESSION)]);

    expect(sessionQueries).toEqual([expect.objectContaining({ id: [SESSION] })]);
  });
});

const unchecked = (routes: Parameters<typeof mockRoutes>[0]) =>
  mockRoutes({ ...emptyHistory, ...routes }, { specChecked: false });

describe('Transaction Search answers that lack fields or have them in another type', () => {
  it('still reads the next page when PayPal counts the pages as text', async () => {
    const calls = unchecked({
      [searchRoute(1)]: { body: brokenAt(recordedSearchPage([], 1, 2), ['total_pages'], '2') },
      [searchRoute(2)]: page([], 2, 2),
    });

    await run([]);

    expect(paths(calls)).toEqual([searchRoute(1), searchRoute(2), historyRoute(1)]);
  });

  it.each([
    ['without transaction details', ['transaction_details']],
    ['with a row without transaction info', ['transaction_details', 0, 'transaction_info']],
  ])('reads a page %s as PayPal sends it, without an error', async (_name, path) => {
    const calls = unchecked({ [searchRoute(1)]: { body: brokenAt(recordedSearchPage([transaction()]), path, null) } });

    const logs = await run([]);

    expect(logs).toEqual([]);
    expect(paths(calls)).toEqual([searchRoute(1), historyRoute(1)]);
  });

  const badRowNextToAGoodOne = (path: string[], ...value: unknown[]) => {
    const good = transaction('T0006', 'S', { transaction_id: 'TX2', custom_field: OTHER_SESSION });
    const rows = recordedSearchPage([transaction(), good]);
    return { body: brokenAt(rows, ['transaction_details', 0, 'transaction_info', ...path], ...value) };
  };
  const REPORT_OF_THE_GOOD_ROW: unknown = expect.objectContaining({
    kind: 'capture-without-session',
    ids: { transaction_id: 'TX2', custom_field: OTHER_SESSION },
  });

  it('reports a row without transaction id and the good row next to it', async () => {
    const unknownId = 'GET /v2/payments/authorizations/undefined';
    const calls = unchecked({
      [searchRoute(1)]: badRowNextToAGoodOne(['transaction_id']),
      [unknownId]: { body: authorizationOf('CREATED') },
    });

    await run([]);

    expect(alerts()).toEqual([
      {
        kind: 'authorization-without-session',
        reference: undefined,
        ids: { transaction_id: undefined, custom_field: SESSION },
        amount: { currency_code: 'EUR', value: '10.50' },
      },
      REPORT_OF_THE_GOOD_ROW,
    ]);
    expect(paths(calls)).toEqual([searchRoute(1), historyRoute(1), unknownId]);
  });

  it.each([
    ['whose session id is null', ['custom_field'], null],
    ['whose session id is a number', ['custom_field'], 7],
    ['whose event code is a number', ['transaction_event_code'], 7],
  ])('reports the good row next to a row %s', async (_name, path, value) => {
    unchecked({ [searchRoute(1)]: badRowNextToAGoodOne(path, value) });

    await run([]);

    expect(alerts()).toEqual([REPORT_OF_THE_GOOD_ROW]);
  });

  it.each([
    ['without its currency', ['transaction_amount', 'currency_code'], { value: '10.50' }],
    ['that is null', ['transaction_amount'], null],
  ])('reports the amount of a row %s as PayPal sends it', async (_name, path, amount) => {
    const value = path.length === 1 ? [amount] : [];
    unchecked({ [searchRoute(1)]: badRowNextToAGoodOne(path, ...value), ...authorizationStatus('TX1', 'CREATED') });

    await run([]);

    expect(alerts()).toEqual([
      expect.objectContaining({ kind: 'authorization-without-session', amount }),
      REPORT_OF_THE_GOOD_ROW,
    ]);
  });

  it.each([
    ['is null', null],
    ['has rows that are no list', { transaction_details: 7 }],
    ['has a row that is null', { transaction_details: [null] }],
  ])('logs the page that %s', async (_name, body) => {
    const calls = unchecked({ [searchRoute(1)]: { body } });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for page 1: PayPal answered in a form the plugin cannot read',
    ]);
    expect(paths(calls)).toEqual([searchRoute(1), historyRoute(1)]);
  });

  it('reports no authorization whose status PayPal sends as no text', async () => {
    const authorizationPath = 'GET /v2/payments/authorizations/TX1';
    unchecked({
      [searchRoute(1)]: page([transaction()]),
      ...brokenAt(authorizationStatus('TX1', 'CREATED'), [authorizationPath, 'body', 'status'], 1),
    });

    const logs = await run([]);

    expect({ logs, alerts: alerts() }).toEqual({ logs: [], alerts: [] });
  });

  it('logs the transaction when PayPal answers its authorization with null', async () => {
    unchecked({
      [searchRoute(1)]: page([transaction()]),
      'GET /v2/payments/authorizations/TX1': { body: null },
    });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for transaction TX1: PayPal get authorization failed: 200 INVALID_RESPONSE_BODY',
    ]);
  });
});
