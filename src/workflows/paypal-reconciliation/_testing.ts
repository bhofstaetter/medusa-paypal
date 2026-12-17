import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';

import { configRegistrationOf, providerEntryOf } from '../paypal-checkout/_testing';
import type { PayPalOrderState, SessionState } from './lib/types';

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
  ...overrides,
});

export const sessionStateOf = (overrides: Partial<SessionState> = {}): SessionState => ({
  id: 'payses_1',
  created_at: HOURS_AGO(5),
  paypal_order_id: 'ORDER1',
  order_id: 'order_1',
  order_canceled: false,
  order_status: null,
  order_canceled_at: null,
  order_capture_ids: [],
  payment_link: false,
  payment: paymentStateOf(),
  ...overrides,
});

// PayPal credentials come from the provider options in the container, not from the environment
export const ENV: Record<string, string | undefined> = {};

type Row = Record<string, unknown>;
type GraphFilters = { created_at?: { $gte: Date }; status?: string };
type GraphQuery = { entity: string; filters: GraphFilters; withDeleted?: boolean };

const matches = ({ created_at, status }: GraphFilters, row: Row) =>
  (created_at === undefined || new Date(String(row.created_at)) >= created_at.$gte) &&
  (status === undefined || row.status === status);

export function sessionRow(overrides: Row = {}): Row {
  return {
    id: 'payses_1',
    created_at: HOURS_AGO(5).toISOString(),
    data: { paypal_order_id: 'ORDER1' },
    payment: null,
    payment_collection: { order: null },
    ...overrides,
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

export const withOrder = { payment_collection: { order: { id: 'order_1' } } };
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

export const paypalOrder = (payments: Payments = {}, status = 'COMPLETED') => ({
  id: 'ORDER1',
  status,
  purchase_units: [{ payments }],
});
export const authorization = (status: string, hoursAgo = 5) => ({
  id: 'AUTH1',
  status,
  create_time: HOURS_AGO(hoursAgo).toISOString(),
});
export const capture = (status: string, value?: string, hoursAgo?: number) => ({
  id: 'CAP1',
  status,
  ...(value === undefined ? {} : { amount: { currency_code: 'EUR', value } }),
  ...(hoursAgo === undefined ? {} : { create_time: HOURS_AGO(hoursAgo).toISOString() }),
});
export const refund = (value: string) => ({ id: 'REF1', amount: { currency_code: 'EUR', value } });

export function setup(
  rows: Row[],
  orders: Record<string, object | number>,
  cancelPayment: (id: string) => Promise<void> = async () => {},
  emitFailure?: unknown,
) {
  const queries: GraphQuery[] = [];
  const logs: string[] = [];
  const canceled: string[] = [];
  const events: { name: string; data: unknown }[] = [];
  const requests: { method: string; url: string; requestId: string | null }[] = [];
  const log = (level: string) => (message: string) => {
    logs.push(`${level} ${message}`);
  };
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: {
      graph: async (query: GraphQuery) => {
        queries.push(query);
        return { data: rows.filter((row) => matches(query.filters, row)) };
      },
    },
    [ContainerRegistrationKeys.LOGGER]: { info: log('info'), warn: log('warn'), error: log('error') },
    [Modules.EVENT_BUS]: {
      emit: async (event: { name: string; data: unknown }) => {
        if (emitFailure !== undefined) {
          throw emitFailure;
        }
        events.push(event);
      },
    },
    [Modules.PAYMENT]: {
      cancelPayment: async (id: string) => {
        canceled.push(id);
        await cancelPayment(id);
      },
    },
    [Modules.LOCKING]: { execute: async (_keys: string, job: () => Promise<unknown>) => job() },
  };
  const fetchStub = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push({ method: init.method ?? 'GET', url, requestId: headers.get('PayPal-Request-Id') });
    if (url.endsWith('/v1/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }));
    }
    const order = Object.entries(orders).find(([id]) => url.endsWith(`/v2/checkout/orders/${id}`))?.[1];
    if (init.method === 'POST') {
      return new Response('{}');
    }
    return typeof order === 'number' ? new Response('{}', { status: order }) : new Response(JSON.stringify(order));
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container fills only resolve
  const container = { resolve: (key: string) => registrations[key] } as MedusaContainer;
  return { container, registrations, queries, logs, canceled, events, requests, fetchStub };
}

export const outcomesOf = (logs: string[]) =>
  logs.map((entry) => entry.match(/ALERT reconciliation (\S+)/)?.[1] ?? entry.split(' ')[0]);
