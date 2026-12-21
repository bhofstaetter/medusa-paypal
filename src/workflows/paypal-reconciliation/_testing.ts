import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';

import {
  recordedBody,
  recordedReply,
  authorizationOf,
  captureOf,
  orderOf,
  refundOf,
} from '../../providers/paypal/_testing';
import { containerOf } from '../payment-links/_testing';
import { configRegistrationOf, providerEntryOf } from '../paypal-checkout/_testing';
import { eventBusOf, inMemoryLocking, type Event } from './__tests__/medusa-modules';
import type { PayPalOrderState, SessionState } from './lib/types';

export { eventBusOf, heldLocksOf, inMemoryLocking, isLockHeld } from './__tests__/medusa-modules';
export type { Event } from './__tests__/medusa-modules';

export const NOW = new Date('2026-01-10T12:00:00Z');
export const HOURS_AGO = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);

type MedusaPaymentState = NonNullable<SessionState['payment']>;

export const paymentStateOf = (overrides: Partial<MedusaPaymentState> = {}): MedusaPaymentState => ({
  id: 'pay_1',
  created_at: HOURS_AGO(5),
  currency_code: 'eur',
  captured_at: HOURS_AGO(4),
  canceled_at: null,
  capture_rows: [],
  refunded_amount: 0,
  refund_keys: [],
  refund_ids: [],
  ...overrides,
});

export const sessionStateOf = (overrides: Partial<SessionState> = {}): SessionState => ({
  id: 'payses_1',
  created_at: HOURS_AGO(5),
  paypal_order_id: 'ORDER1',
  payment_collection_id: 'pay_col_1',
  paypal_ids: ['ORDER1'],
  order_id: 'order_1',
  order_canceled: false,
  order_status: null,
  order_canceled_at: null,
  order_capture_ids: [],
  payment_link: false,
  payment: paymentStateOf(),
  ...overrides,
});

// Transaction Search windows of a run at NOW: the last 7 days, and the history slice of UTC hour 12
export const searchRoute = (page = 1) =>
  `GET /v1/reporting/transactions?start_date=2026-01-03T12%3A00%3A00Z&end_date=2026-01-10T12%3A00%3A00Z&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=${page}`;
export const historyRoute = (page = 1) =>
  `GET /v1/reporting/transactions?start_date=2025-09-28T00%3A00%3A00Z&end_date=2025-10-05T12%3A00%3A00Z&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=${page}`;
export const EMPTY_SEARCH = { body: recordedBody('transaction-search', 'search empty') };
export const emptyHistory = { [historyRoute()]: EMPTY_SEARCH };

// PayPal credentials come from the provider options in the container, not from the environment
export const ENV: Record<string, string | undefined> = {};

type Row = Record<string, unknown>;
type Range = { $gte?: Date; $lt?: Date };
type JsonFilter = Record<string, { $in: string[] }>;
type PaymentFilter = {
  captured_at?: Range | null;
  canceled_at?: Range | null;
  data?: JsonFilter;
  refunds?: { created_at: Range };
};
type GraphFilters = {
  created_at?: Range;
  canceled_at?: Range;
  status?: string;
  id?: string | string[];
  data?: JsonFilter;
  $or?: GraphFilters[];
  payment?: PaymentFilter;
};
type GraphQuery = { entity: string; filters: GraphFilters; withDeleted?: boolean };

const dateOf = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const inRange = (value: unknown, { $gte, $lt }: Range) =>
  value !== null &&
  value !== undefined &&
  ($gte === undefined || dateOf(value) >= $gte) &&
  ($lt === undefined || dateOf(value) < $lt);
const matchesDate = (value: unknown, filter: Range | null | undefined) =>
  filter === undefined || (filter === null ? value === null || value === undefined : inRange(value, filter));
const matchesJson = (data: unknown, filter: JsonFilter | undefined) =>
  filter === undefined ||
  Object.entries(filter).every(([field, { $in }]) => {
    const value: unknown = data !== null && typeof data === 'object' ? Reflect.get(data, field) : undefined;
    return typeof value === 'string' && $in.includes(value);
  });

type Payment = {
  captured_at?: unknown;
  canceled_at?: unknown;
  data?: unknown;
  refunds?: { created_at?: unknown }[];
} | null;

function matchesPayment(payment: Payment | undefined, paymentFilter: PaymentFilter | undefined) {
  return (
    paymentFilter === undefined ||
    (payment !== null &&
      payment !== undefined &&
      matchesDate(payment.captured_at, paymentFilter.captured_at) &&
      matchesDate(payment.canceled_at, paymentFilter.canceled_at) &&
      matchesJson(payment.data, paymentFilter.data) &&
      (paymentFilter.refunds === undefined ||
        (payment.refunds ?? []).some(({ created_at }) => inRange(created_at, paymentFilter.refunds?.created_at ?? {}))))
  );
}

function postgresFilterMatcherOf(filters: GraphFilters): (row: Row) => boolean {
  const ids = filters.id === undefined ? undefined : new Set([filters.id].flat());
  const alternatives = filters.$or?.map(postgresFilterMatcherOf);
  const paymentFilter = filters.payment;
  return (row) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows are built by sessionRow and paymentRow
    const payment = row.payment as Payment | undefined;
    return (
      (filters.created_at === undefined || inRange(row.created_at, filters.created_at)) &&
      (filters.status === undefined || row.status === filters.status) &&
      (ids === undefined || ids.has(String(row.id))) &&
      matchesJson(row.data, filters.data) &&
      (alternatives === undefined || alternatives.some((matches) => matches(row))) &&
      matchesPayment(payment, paymentFilter)
    );
  };
}

type OrderOfRow = { id: string; canceled_at?: unknown };

export function graphOf(rows: Row[], queries: GraphQuery[] = []) {
  return (query: GraphQuery) => {
    queries.push(query);
    if (query.entity === 'order') {
      const canceledSince = query.filters.canceled_at ?? {};
      const orders = rows.flatMap((row) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows are built by sessionRow
        const order = (row.payment_collection as { order?: OrderOfRow | null }).order;
        return order && inRange(order.canceled_at, canceledSince)
          ? [{ id: order.id, payment_collections: [{ payment_sessions: [{ id: row.id }] }] }]
          : [];
      });
      return Promise.resolve({ data: orders });
    }
    return Promise.resolve({ data: rows.filter(postgresFilterMatcherOf(query.filters)) });
  };
}

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const rowAt = (row: Row | undefined, field: string) => {
  const value = row?.[field];
  return isRow(value) ? value : undefined;
};
const rowsAt = (row: Row | undefined, field: string) => {
  const value = row?.[field];
  return Array.isArray(value) ? value.filter(isRow) : [];
};

type RemoteQuery = { entryPoint: string; variables: Record<string, unknown> };
type BookingQuery = Pick<GraphQuery, 'entity'> & { filters: Row };

function medusaRowsOf(rows: Row[]) {
  const collections = () => rows.map((row) => rowAt(row, 'payment_collection'));
  const sessionOfPayment = (id: unknown) => rows.find((row) => rowAt(row, 'payment')?.['id'] === id);
  const collectionOfOrder = (id: unknown) =>
    collections().find((collection) => rowAt(collection, 'order')?.['id'] === id);
  return {
    sessionOfPayment,
    collectionOfOrder,
    paymentById: (id: unknown) => rowAt(sessionOfPayment(id), 'payment'),
    collectionById: (id: unknown) => collections().find((collection) => collection?.['id'] === id),
    orderById: (id: unknown) => rowAt(collectionOfOrder(id), 'order'),
    transactions: () => collections().flatMap((collection) => rowsAt(rowAt(collection, 'order'), 'transactions')),
  };
}
type MedusaRows = ReturnType<typeof medusaRowsOf>;

const amountsOf = (row: Row | undefined, field: string) =>
  rowsAt(row, field).map(({ amount }) => ({ raw_amount: amount }));

function remoteQueryOf(medusa: MedusaRows) {
  return ({ entryPoint, variables }: RemoteQuery) => {
    const session = medusa.sessionOfPayment(variables['id']);
    const payment = rowAt(session, 'payment');
    const order = medusa.orderById(variables['id']);
    const answers: Record<string, unknown[]> = {
      payment: payment
        ? [
            {
              ...payment,
              payment_collection_id: rowAt(session, 'payment_collection')?.['id'],
              captures: amountsOf(payment, 'captures'),
              refunds: amountsOf(payment, 'refunds'),
            },
          ]
        : [],
      order_payment_collection: [{ order: rowAt(medusa.collectionById(variables['payment_collection_id']), 'order') }],
      order: order ? [{ ...order, summary: { pending_difference: 0 } }] : [],
    };
    return Promise.resolve(answers[entryPoint] ?? []);
  };
}

function bookingGraphOf(medusa: MedusaRows, changes: Row[]) {
  return ({ entity, filters }: BookingQuery) => {
    const answers: Record<string, () => unknown[]> = {
      refund: () =>
        rowsAt(medusa.paymentById(filters['payment_id']), 'refunds').filter(
          ({ idempotency_key }) => idempotency_key === filters['idempotency_key'],
        ),
      order_transaction: () =>
        medusa
          .transactions()
          .filter(
            ({ reference, reference_id }) =>
              reference === filters['reference'] && reference_id === filters['reference_id'],
          ),
      orders: () => {
        const collection = medusa.collectionOfOrder(filters['id']);
        const order = rowAt(collection, 'order');
        return order ? [{ ...order, payment_collections: [{ id: collection?.['id'] }] }] : [];
      },
      order_change: () =>
        changes.filter(({ order_id, status }) => order_id === filters['order_id'] && status === 'pending'),
    };
    const answer = answers[entity];
    return answer && Promise.resolve({ data: answer() });
  };
}

function orderModuleOf(medusa: MedusaRows, changes: Row[]) {
  return {
    createOrderChange: (input: Row) => {
      const change: Row = { ...input, id: `ordch_${changes.length + 1}`, status: 'pending', version: 1 };
      changes.push(change);
      return Promise.resolve(change);
    },
    addOrderAction: (actions: Row[]) =>
      Promise.resolve(actions.map((action, index): Row => ({ ...action, id: `ordchact_${index + 1}` }))),
    confirmOrderChange: (confirmed: { id: string }[]) => {
      const done = changes.filter(({ id }) => confirmed.some((change) => change.id === id));
      for (const change of done) {
        change['status'] = 'confirmed';
      }
      return Promise.resolve(done);
    },
    listOrderTransactions: ({ $or }: { $or: Row[] }) =>
      Promise.resolve(
        medusa
          .transactions()
          .filter((transaction) =>
            $or.some(
              ({ order_id, reference, reference_id }) =>
                order_id === transaction['order_id'] &&
                reference === transaction['reference'] &&
                reference_id === transaction['reference_id'],
            ),
          ),
      ),
    addOrderTransactions: (transactions: Row[]) => {
      const added = transactions.map((transaction, index): Row => ({ ...transaction, id: `ordtrx_${index + 1}` }));
      for (const transaction of added) {
        const order = medusa.orderById(transaction['order_id']);
        if (order) {
          order['transactions'] = [...rowsAt(order, 'transactions'), transaction];
        }
      }
      return Promise.resolve(added);
    },
  };
}

function refundBookingOf(rows: Row[]) {
  const medusa = medusaRowsOf(rows);
  const changes: Row[] = [];
  const refundPayment = (input: Row) => {
    const payment = medusa.paymentById(input['payment_id']);
    const refunds = rowsAt(payment, 'refunds');
    const refund = { ...input, id: `ref_${refunds.length + 1}` };
    if (payment) {
      payment['refunds'] = [...refunds, refund];
    }
    return Promise.resolve({ ...payment, refunds: [refund] });
  };
  return {
    remoteQuery: remoteQueryOf(medusa),
    graph: bookingGraphOf(medusa, changes),
    order: orderModuleOf(medusa, changes),
    refundPayment,
  };
}

export const lockKeysOf = (rows: Row[], cartIds = ['cart_1']) => [
  ...new Set([
    'paypal-reconciliation',
    ...cartIds,
    ...rows.flatMap((row) => {
      const payment = rowAt(row, 'payment');
      return [
        `paypal-reconciliation:${String(row['id'])}`,
        `paypal:payment-collection:${String(rowAt(row, 'payment_collection')?.['id'])}`,
        ...(payment ? [`payment-refund:${String(payment['id'])}`] : []),
      ];
    }),
  ]),
];

export function lockingOf() {
  const held = new Set<string>();
  const executed: string[] = [];
  return {
    execute: async (key: string, job: () => Promise<unknown>) => {
      executed.push(key);
      if (held.has(key)) {
        throw new MedusaError(MedusaError.Types.CONFLICT, `Failed to acquire lock for key "${key}"`);
      }
      held.add(key);
      try {
        return await job();
      } finally {
        held.delete(key);
      }
    },
    acquire: (key: string) => {
      if (held.has(key)) {
        return Promise.reject(new MedusaError(MedusaError.Types.CONFLICT, `Failed to acquire lock for key "${key}"`));
      }
      held.add(key);
      return Promise.resolve();
    },
    release: (keys: string | string[]) => Promise.resolve([keys].flat().every((key) => held.delete(key))),
    held,
    executed,
  };
}

// Medusa's caching module as the reconciliation uses it; keeps the ttl of each entry so tests can read it
export function cacheOf() {
  const entries = new Map<string, { data: unknown; ttl: number | undefined }>();
  return {
    entries,
    get: ({ key }: { key: string }) => Promise.resolve(entries.get(key)?.data ?? null),
    set: ({ key, data, ttl }: { key: string; data: unknown; ttl?: number }) => {
      entries.set(key, { data, ttl });
      return Promise.resolve();
    },
  };
}

export function sessionRow(overrides: Row = {}): Row {
  const collection = overrides['payment_collection'];
  return {
    id: 'payses_1',
    created_at: HOURS_AGO(5).toISOString(),
    data: { paypal_order_id: 'ORDER1' },
    payment: null,
    ...overrides,
    payment_collection: {
      id: 'pay_col_1',
      order: null,
      ...(typeof collection === 'object' && collection !== null ? collection : {}),
    },
  };
}

export function paymentRow(overrides: Row = {}): Row {
  return {
    id: 'pay_1',
    created_at: HOURS_AGO(5).toISOString(),
    currency_code: 'eur',
    captured_at: null,
    canceled_at: null,
    captures: [],
    refunds: [],
    ...overrides,
  };
}

export const withOrder = { payment_collection: { id: 'pay_col_1', order: { id: 'order_1' } } };
export const withCapturedOrder = {
  payment_collection: { order: { id: 'order_1', transactions: [{ reference: 'capture', reference_id: 'capt_1' }] } },
};
export const canceledOrderSince = (hours: number, overrides: Row = {}) => ({
  payment_collection: {
    order: { id: 'order_1', status: 'canceled', canceled_at: HOURS_AGO(hours).toISOString(), ...overrides },
  },
});
export const withCanceledOrder = canceledOrderSince(2);

type Payments = NonNullable<NonNullable<PayPalOrderState['purchase_units']>[number]['payments']>;

// A recorded PayPal order of this status (unrecordable.ts for states the sandbox does not reach) with the given payments
export const paypalOrder = (payments: Payments = {}, status = 'COMPLETED') => {
  const recorded = orderOf(status);
  const [unit] = recorded.purchase_units;
  return { ...recorded, id: 'ORDER1', purchase_units: [{ ...unit, payments }] };
};
export const authorization = (status: string, hoursAgo = 5) => ({
  ...authorizationOf(status),
  id: 'AUTH1',
  status,
  create_time: HOURS_AGO(hoursAgo).toISOString(),
});
export const capture = (status: string, value?: string, hoursAgo?: number) => ({
  ...captureOf(status),
  id: 'CAP1',
  status,
  ...(value === undefined ? {} : { amount: { currency_code: 'EUR', value } }),
  ...(hoursAgo === undefined ? {} : { create_time: HOURS_AGO(hoursAgo).toISOString() }),
});
// A refund Medusa sent (custom_id medusa-refund.<key>), as recorded; reconciliation alerts it but never books it itself
export const refund = (value: string) => ({ ...refundOf(), id: 'REF1', amount: { currency_code: 'EUR', value } });

const OUTSIDE_HOURLY_WINDOWS_HOURS = 100 * 24 + 5;
const OUTSIDE_HOURLY_WINDOWS = HOURS_AGO(OUTSIDE_HOURLY_WINDOWS_HOURS).toISOString();
export const ORDER_PATH = 'GET /v2/checkout/orders/ORDER1';
export const voidedAtPayPal = {
  body: paypalOrder({ authorizations: [authorization('VOIDED', OUTSIDE_HOURLY_WINDOWS_HOURS)] }),
};
export const authorizedOutsideHourlyWindows = (overrides: Record<string, unknown> = {}) =>
  sessionRow({
    created_at: OUTSIDE_HOURLY_WINDOWS,
    status: 'authorized',
    payment: paymentRow({ created_at: OUTSIDE_HOURLY_WINDOWS, data: { authorization_id: 'AUTH1' } }),
    ...withOrder,
    ...overrides,
  });

export function setup(
  rows: Row[],
  orders: Record<string, object | number>,
  cancelPayment: (id: string) => Promise<void> = async () => {},
  emitFailure?: unknown,
) {
  const queries: GraphQuery[] = [];
  const graph = graphOf(rows, queries);
  const booking = refundBookingOf(rows);
  const logs: string[] = [];
  const canceled: string[] = [];
  const events: Event[] = [];
  const locking = inMemoryLocking();
  const requests: { method: string; url: string; requestId: string | null }[] = [];
  const log = (level: string) => (message: string) => {
    logs.push(`${level} ${message}`);
  };
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: { graph: (query: GraphQuery) => booking.graph(query) ?? graph(query) },
    [ContainerRegistrationKeys.REMOTE_QUERY]: booking.remoteQuery,
    [Modules.ORDER]: booking.order,
    [ContainerRegistrationKeys.LOGGER]: { info: log('info'), warn: log('warn'), error: log('error') },
    [Modules.EVENT_BUS]: eventBusOf(events, emitFailure),
    [Modules.PAYMENT]: {
      cancelPayment: async (id: string) => {
        canceled.push(id);
        await cancelPayment(id);
      },
      refundPayment: booking.refundPayment,
    },
    [Modules.LOCKING]: locking,
    [Modules.CACHING]: cacheOf(),
  };
  const fetchStub = (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push({ method: init.method ?? 'GET', url, requestId: headers.get('PayPal-Request-Id') });
    if (url.endsWith('/v1/oauth2/token')) {
      return Promise.resolve(new Response(JSON.stringify(recordedBody('order-created', 'token'))));
    }
    const order = Object.entries(orders).find(([id]) => url.endsWith(`/v2/checkout/orders/${id}`))?.[1];
    const isVoidAuthorization = init.method === 'POST';
    if (isVoidAuthorization) {
      const voidReply = recordedReply('void-authorization', 'void');
      return Promise.resolve(new Response(null, { status: voidReply.status }));
    }
    return Promise.resolve(
      typeof order === 'number' ? new Response('{}', { status: order }) : new Response(JSON.stringify(order)),
    );
  };
  const container = containerOf(registrations);
  return { container, registrations, locking, queries, logs, canceled, events, requests, fetchStub };
}

export const outcomesOf = (logs: string[]) =>
  logs.map((entry) => entry.match(/ALERT reconciliation (\S+)/)?.[1] ?? entry.split(' ')[0]);
