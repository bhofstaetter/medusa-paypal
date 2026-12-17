import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { errorBody, mockPayPal } from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import { graphOf, lockingOf, searchRoute } from '../_testing';
import { reconcilePayPalPayments } from '../index';

const NOW = new Date('2026-01-10T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();
const SESSION = 'payses_01HZ0000000000000000000001';
const OTHER_SESSION = 'payses_01HZ0000000000000000000002';
const ENV = {};
const notAuthorized = {
  name: 'NOT_AUTHORIZED',
  message: 'Authorization failed due to insufficient permissions.',
  debug_id: 'debug1',
};
const invalidRequest = {
  name: 'INVALID_REQUEST',
  message: 'Request is not well-formed, syntactically incorrect, or violates schema.',
  debug_id: 'debug1',
};

const transaction = (info: Record<string, unknown> = {}) => ({
  transaction_info: {
    transaction_id: 'TX1',
    transaction_event_code: 'T1300',
    transaction_initiation_date: hoursAgo(3),
    transaction_amount: { currency_code: 'EUR', value: '10.50' },
    transaction_status: 'S',
    custom_field: SESSION,
    ...info,
  },
});
const page = (transactions: object[], number = 1, totalPages = 1) => ({
  body: { transaction_details: transactions, page: number, total_pages: totalPages, total_items: transactions.length },
});
const paypalOrderRoute = (payments: object) => ({
  'GET /v2/checkout/orders/ORDER1': {
    body: { id: 'ORDER1', status: 'COMPLETED', purchase_units: [{ custom_id: SESSION, payments }] },
  },
});
const authorizationStatus = (id: string, status: string) => ({
  [`GET /v2/payments/authorizations/${id}`]: { body: { id, status } },
});
const voidRoute = (id: string) => ({ [`POST /v2/payments/authorizations/${id}/void`]: { status: 204 } });

type SessionRow = {
  id: string;
  created_at: string;
  data: object;
  payment: null;
  payment_collection: { order: { id: string } | null };
};
// Older than every window that reads sessions without Transaction Search
const OLD_SESSION_HOURS = 100 * 24 + 5;
const sessionRow = (id: string, orderId: string | null = null, createdHoursAgo = OLD_SESSION_HOURS): SessionRow => ({
  id,
  created_at: hoursAgo(createdHoursAgo),
  data: { paypal_order_id: 'ORDER1' },
  payment: null,
  payment_collection: { order: orderId === null ? null : { id: orderId } },
});

const sessionQueries: unknown[] = [];
const events: unknown[] = [];

async function run(sessions: SessionRow[], env: Record<string, string> = ENV, lookupError?: unknown) {
  sessionQueries.length = 0;
  events.length = 0;
  const logs: string[] = [];
  const log = (level: string) => (message: string) => {
    logs.push(`${level} ${message}`);
  };
  const graph = graphOf(sessions);
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: {
      graph: async (query: Parameters<typeof graph>[0]) => {
        if (query.filters.id) {
          sessionQueries.push(query.filters);
          if (lookupError !== undefined) {
            throw lookupError;
          }
        }
        return graph(query);
      },
    },
    [ContainerRegistrationKeys.LOGGER]: { info: log('info'), warn: log('warn'), error: log('error') },
    [Modules.PAYMENT]: { cancelPayment: async () => {} },
    [Modules.EVENT_BUS]: { emit: async (event: { data: unknown }) => void events.push(event.data) },
    [Modules.LOCKING]: lockingOf(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container fills only resolve
  const container = { resolve: (key: string) => registrations[key] } as MedusaContainer;
  await reconcilePayPalPayments(container, env, NOW);
  return logs;
}

const paths = (calls: { method: string; path: string }[]) => calls.map(({ method, path }) => `${method} ${path}`);

describe('PayPal Transaction Search reconciliation', () => {
  it('reads every page of the last 24 hours in one window', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ custom_field: 'INVOICE-1' })], 1, 2),
      [searchRoute(2)]: page([transaction({ transaction_id: 'TX2' })], 2, 2),
      ...authorizationStatus('TX2', 'CREATED'),
      ...voidRoute('TX2'),
    });

    await run([]);

    expect(paths(calls)).toEqual([
      searchRoute(1),
      searchRoute(2),
      'GET /v2/payments/authorizations/TX2',
      'POST /v2/payments/authorizations/TX2/void',
    ]);
  });

  it.each(['T1300', 'T1301'])('voids a %s authorization without a Medusa session with a request id', async (code) => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_event_code: code })]),
      ...authorizationStatus('TX1', 'CREATED'),
      ...voidRoute('TX1'),
    });

    const logs = await run([]);

    expect({ requestId: calls.at(-1)?.headers['paypal-request-id'], logs }).toEqual({
      requestId: expect.stringMatching(new RegExp(`^${SESSION}-void-[0-9a-f-]{36}$`)),
      logs: [expect.stringMatching(/^info \[paypal\] transaction-search voided authorization TX1 .*payses_01HZ/)],
    });
  });

  it('still reports a voided authorization of a session-less transaction when the void response is lost', async () => {
    let voidSent = false;
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_event_code: 'T1300' })]),
      'GET /v2/payments/authorizations/TX1': () => ({ body: { id: 'TX1', status: voidSent ? 'VOIDED' : 'CREATED' } }),
      'POST /v2/payments/authorizations/TX1/void': () => {
        voidSent = true;
        return { status: 422, body: errorBody('UNPROCESSABLE_ENTITY') };
      },
    });
    const logs = await run([]);

    expect({ voidRequests: calls.filter((call) => call.path.endsWith('/void')).length, logs }).toEqual({
      voidRequests: 1,
      logs: [expect.stringMatching(/^info \[paypal\] transaction-search voided authorization TX1/)],
    });
  });

  it('ignores transactions whose custom_field is no Medusa session id', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([
        transaction({ custom_field: 'INVOICE-1' }),
        transaction({ custom_field: undefined }),
        transaction({ transaction_event_code: 'T0006', custom_field: 'ORDER-7' }),
      ]),
    });

    const logs = await run([]);

    expect({ calls: paths(calls), logs }).toEqual({
      calls: [searchRoute(1)],
      logs: [],
    });
  });

  it('leaves an authorization younger than one hour alone', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_initiation_date: hoursAgo(0.5) })]),
    });

    await run([]);

    expect(calls).toHaveLength(1);
  });

  it('reads the PayPal order of an existing session instead of voiding its authorization', async () => {
    const calls = mockPayPal({ [searchRoute(1)]: page([transaction()]), ...paypalOrderRoute({}) });

    await run([sessionRow(SESSION)]);

    expect(paths(calls)).toEqual([searchRoute(1), 'GET /v2/checkout/orders/ORDER1']);
  });

  it.each(['VOIDED', 'CAPTURED'])('does not void an authorization PayPal reports as %s', async (status) => {
    const calls = mockPayPal({ [searchRoute(1)]: page([transaction()]), ...authorizationStatus('TX1', status) });

    await run([]);

    expect(paths(calls).filter((call) => call.startsWith('POST'))).toEqual([]);
  });

  it('alerts a capture without a Medusa session', async () => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction({
          transaction_event_code: 'T0006',
          paypal_reference_id: 'ORDER1',
          paypal_reference_id_type: 'ODR',
        }),
      ]),
    });

    const logs = await run([]);

    expect(logs).toEqual([
      `error [paypal] ALERT transaction-search capture-without-order ${JSON.stringify({
        custom_field: SESSION,
        transaction_id: 'TX1',
        paypal_reference_id: 'ORDER1',
        amount: { currency_code: 'EUR', value: '10.50' },
      })}`,
    ]);
  });

  it('reads the PayPal order of a capture of an existing session without an order and alerts it there', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_event_code: 'T0006' })]),
      ...paypalOrderRoute({ captures: [{ id: 'CAP1', status: 'COMPLETED', create_time: hoursAgo(3) }] }),
    });

    const logs = await run([sessionRow(SESSION)]);

    expect({ calls: paths(calls), logs }).toEqual({
      calls: [searchRoute(1), 'GET /v2/checkout/orders/ORDER1', 'GET /v2/checkout/orders/ORDER1'],
      logs: [expect.stringContaining('ALERT reconciliation capture-without-order')],
    });
  });

  it('ignores a denied capture and unrelated event codes', async () => {
    mockPayPal({
      [searchRoute(1)]: page([
        transaction({ transaction_event_code: 'T0006', transaction_status: 'D' }),
        transaction({ transaction_event_code: 'T1107', custom_field: OTHER_SESSION }),
        transaction({ transaction_event_code: 'T1302', custom_field: OTHER_SESSION }),
      ]),
    });

    expect(await run([])).toEqual([]);
  });

  it('alerts loudly, once a day, when the PayPal app may not search transactions, and still reads recent sessions', async () => {
    const calls = mockPayPal({ [searchRoute(1)]: { status: 403, body: notAuthorized }, ...paypalOrderRoute({}) });

    const logs = await run([sessionRow(SESSION, 'order_1', 2)]);

    expect({ calls: paths(calls), logs, events }).toEqual({
      calls: [searchRoute(1), 'GET /v2/checkout/orders/ORDER1'],
      logs: [
        'error [paypal] ALERT transaction-search-not-permitted: the PayPal app may not use Transaction Search, which reconciliation requires; enable "Transaction Search" for the REST app in the PayPal developer dashboard. Until then, changes at PayPal to payments older than 6 hours are found only by the weekly check (PayPal transaction search failed: 403 NOT_AUTHORIZED (debug id debug1))',
      ],
      events: [{ kind: 'transaction-search-not-permitted', reference: '2026-01-10', ids: {} }],
    });
  });

  it('logs other search failures as errors', async () => {
    mockPayPal({ [searchRoute(1)]: { status: 400, body: invalidRequest } });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for page 1: PayPal transaction search failed: 400 INVALID_REQUEST (debug id debug1)',
    ]);
  });

  it('reads the pages after a failed one; the next runs read the failed one again', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_id: 'TX1' })], 1, 3),
      [searchRoute(2)]: { status: 400, body: invalidRequest },
      [searchRoute(3)]: page([transaction({ transaction_id: 'TX3', custom_field: OTHER_SESSION })], 3, 3),
      ...authorizationStatus('TX1', 'CREATED'),
      ...voidRoute('TX1'),
      ...authorizationStatus('TX3', 'CREATED'),
      ...voidRoute('TX3'),
    });

    const logs = await run([]);

    expect({ voids: paths(calls).filter((call) => call.startsWith('POST')), logs }).toEqual({
      voids: ['POST /v2/payments/authorizations/TX1/void', 'POST /v2/payments/authorizations/TX3/void'],
      logs: [
        'error [paypal] transaction-search failed for page 2: PayPal transaction search failed: 400 INVALID_REQUEST (debug id debug1)',
        `info [paypal] transaction-search voided authorization TX1 of ${SESSION}: no Medusa session exists`,
        `info [paypal] transaction-search voided authorization TX3 of ${OTHER_SESSION}: no Medusa session exists`,
      ],
    });
  });

  it('continues with the next authorization when one cannot be voided', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([transaction(), transaction({ transaction_id: 'TX2', custom_field: OTHER_SESSION })]),
      'GET /v2/payments/authorizations/TX1': { status: 404, body: errorBody('RESOURCE_NOT_FOUND') },
      ...authorizationStatus('TX2', 'CREATED'),
      ...voidRoute('TX2'),
    });

    const logs = await run([]);

    expect({ voided: paths(calls).includes('POST /v2/payments/authorizations/TX2/void'), logs: logs.length }).toEqual({
      voided: true,
      logs: 2,
    });
  });

  it.each(['', 'true'])(
    'voids an authorization of an unknown session when PAYPAL_TRANSACTION_SEARCH is "%s"',
    async (value) => {
      const calls = mockPayPal({
        [searchRoute(1)]: page([transaction()]),
        ...authorizationStatus('TX1', 'CREATED'),
        ...voidRoute('TX1'),
      });

      await run([], { PAYPAL_TRANSACTION_SEARCH: value });

      expect(paths(calls)).toContain('POST /v2/payments/authorizations/TX1/void');
    },
  );

  it('still searches with PAYPAL_TRANSACTION_SEARCH=false, but leaves transactions of unknown sessions alone', async () => {
    const calls = mockPayPal({
      [searchRoute(1)]: page([
        transaction(),
        transaction({ transaction_id: 'TX2', transaction_event_code: 'T0006', custom_field: OTHER_SESSION }),
      ]),
    });

    const logs = await run([], { PAYPAL_TRANSACTION_SEARCH: 'false' });

    expect({ calls: paths(calls), logs }).toEqual({ calls: [searchRoute(1)], logs: [] });
  });
});

describe('PayPal Transaction Search reconciliation details', () => {
  it('names the failed PayPal operation when the authorization cannot be read', async () => {
    mockPayPal({
      [searchRoute(1)]: page([transaction()]),
      'GET /v2/payments/authorizations/TX1': { status: 404, body: errorBody('RESOURCE_NOT_FOUND') },
    });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for transaction TX1: PayPal get authorization failed: 404 RESOURCE_NOT_FOUND (debug id debug1)',
    ]);
  });

  it('names the failed PayPal operation when the authorization cannot be voided', async () => {
    mockPayPal({
      [searchRoute(1)]: page([transaction()]),
      ...authorizationStatus('TX1', 'CREATED'),
      'POST /v2/payments/authorizations/TX1/void': { status: 404, body: errorBody('RESOURCE_NOT_FOUND') },
    });

    const logs = await run([]);

    expect(logs).toEqual([
      'error [paypal] transaction-search failed for transaction TX1: PayPal void failed: 404 RESOURCE_NOT_FOUND (debug id debug1)',
    ]);
  });

  it('logs a failure that is not an Error as unknown', async () => {
    mockPayPal({ [searchRoute(1)]: page([transaction()]) });

    const logs = await run([], ENV, 'offline');

    expect(logs).toEqual(['error [paypal] transaction-search failed: unknown']);
  });

  it('looks up no sessions when no transaction carries a session id', async () => {
    mockPayPal({ [searchRoute(1)]: page([transaction({ custom_field: 'INVOICE-1' })]) });

    await run([]);

    expect(sessionQueries).toEqual([]);
  });

  it('looks up every session id once', async () => {
    mockPayPal({
      [searchRoute(1)]: page([transaction({ transaction_id: 'TX1' }), transaction({ transaction_id: 'TX2' })]),
    });

    await run([sessionRow(SESSION)]);

    expect(sessionQueries).toEqual([expect.objectContaining({ id: [SESSION] })]);
  });
});
