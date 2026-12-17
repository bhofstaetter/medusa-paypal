import type { IEventBusModuleService, Logger } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, vi } from 'vitest';

import { specViolations } from './__tests__/paypal-spec';
import { recordedBody } from './__tests__/recorded';
import PayPalProviderService from './service';

export { specViolations } from './__tests__/paypal-spec';

export type Call = { method: string; path: string; headers: Record<string, string>; body: string | undefined };
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };
type Route = Reply | ((call: Call) => Reply);

const BASE_URL = 'https://api-m.sandbox.paypal.com';

let violations: string[] = [];

afterEach(() => {
  const found = violations;
  violations = [];
  if (found.length > 0) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `PayPal spec violations:\n${found.join('\n')}`);
  }
});

export function mockPayPal(routes: Record<string, Route>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = url.slice(BASE_URL.length);
    const call: Call = {
      method: init.method ?? 'GET',
      path,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    if (path === '/v1/oauth2/token') {
      return new Response(JSON.stringify(recordedBody('order-created', 'token')));
    }
    calls.push(call);
    const route = routes[`${call.method} ${path}`];
    const reply = typeof route === 'function' ? route(call) : (route ?? { status: 500, body: errorBody('NO_ROUTE') });
    violations.push(...specViolations({ ...call, status: reply.status ?? 200, reply: reply.body }));
    return new Response(reply.body === undefined ? undefined : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers,
    });
  });
  return calls;
}

type ServiceOptions = {
  auto_capture?: boolean;
  retrieve_fields?: string[] | undefined;
  failingEventBus?: boolean;
  // Sessions Medusa's database does not hold, e.g. deleted by another backend process
  missingSessions?: string[];
  failingSessionLookup?: boolean;
  failingSessionWrite?: boolean;
};

export function createService(options: ServiceOptions = {}) {
  const {
    failingEventBus,
    missingSessions = [],
    failingSessionLookup,
    failingSessionWrite,
    ...providerOptions
  } = options;
  const sessionLookups: unknown[] = [];
  const sessionWrites: unknown[] = [];
  const paymentSessionService = {
    list: async (filters: { id: string }, config: unknown) => {
      sessionLookups.push([filters, config]);
      if (failingSessionLookup) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'database down');
      }
      return missingSessions.includes(filters.id) ? [] : [{ id: filters.id }];
    },
    update: async (data: unknown) => {
      if (failingSessionWrite) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'database down');
      }
      sessionWrites.push(data);
      return data;
    },
  };
  const logged: string[] = [];
  const emitted: { name: string; data: unknown }[] = [];
  const log = (message: string) => {
    logged.push(message);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only the logger methods used by the service
  const logger = { error: log, warn: log, info: log } as unknown as Logger;
  const eventBus = {
    emit: async (message: { name: string; data: unknown }) => {
      if (failingEventBus) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'event bus down');
      }
      emitted.push(message);
    },
  };
  const service = new PayPalProviderService(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only emit of the event bus
    { logger, event_bus: eventBus as unknown as IEventBusModuleService, paymentSessionService },
    { client_id: 'id', client_secret: 'secret', webhook_id: 'WH1', ...providerOptions },
  );
  return { service, logged, emitted, sessionLookups, sessionWrites };
}

export function sessionData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: 'payses_1',
    paypal_order_id: 'ORDER1',
    intent: 'AUTHORIZE',
    currency_code: 'EUR',
    amount: '10.50',
    status: 'CREATED',
    authorization_id: null,
    capture_id: null,
    ...overrides,
  };
}

export function errorBody(name: string, ...issues: string[]) {
  return {
    name,
    message: name,
    debug_id: 'debug1',
    ...(issues.length > 0 ? { details: issues.map((issue) => ({ issue })) } : {}),
  };
}

export function order(status: string, payments?: object) {
  return {
    id: 'ORDER1',
    status,
    purchase_units: [{ custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' }, payments }],
  };
}

export const capturedPayments = { captures: [{ id: 'CAP1', status: 'COMPLETED' }] };
export const capturedOrderRoute = (...refunds: object[]) => ({
  'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED', { ...capturedPayments, refunds }) },
});

export const receivableBreakdown = {
  gross_amount: { currency_code: 'EUR', value: '10.50' },
  paypal_fee: { currency_code: 'EUR', value: '0.70' },
  net_amount: { currency_code: 'EUR', value: '9.80' },
};
export const convertedReceivableBreakdown = {
  ...receivableBreakdown,
  receivable_amount: { currency_code: 'USD', value: '10.60' },
  exchange_rate: { source_currency: 'EUR', target_currency: 'USD', value: '1.08' },
};
export const feeCapture = (breakdown: object = receivableBreakdown) => ({
  id: 'CAP1',
  status: 'COMPLETED',
  seller_receivable_breakdown: breakdown,
});
export const payableBreakdown = {
  gross_amount: { currency_code: 'EUR', value: '3.00' },
  paypal_fee: { currency_code: 'EUR', value: '0.10' },
  net_amount: { currency_code: 'EUR', value: '2.90' },
  total_refunded_amount: { currency_code: 'EUR', value: '3.00' },
};

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTHORIZATION_VALIDITY_DAYS = 29;

export const payPalTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function authorizationAged(id: string, ageDays: number, status = 'CREATED') {
  const createdAt = Date.now() - ageDays * DAY_MS;
  return {
    id,
    status,
    create_time: payPalTime(createdAt),
    expiration_time: payPalTime(createdAt + AUTHORIZATION_VALIDITY_DAYS * DAY_MS),
  };
}

export const authorizedPayments = { authorizations: [authorizationAged('AUTH1', 0)] };

export function payPalRefund(overrides: Record<string, unknown> = {}) {
  return {
    id: 'REF1',
    status: 'COMPLETED',
    amount: { currency_code: 'EUR', value: '3.00' },
    links: [
      { rel: 'self', method: 'GET', href: 'https://api.sandbox.paypal.com/v2/payments/refunds/REF1' },
      { rel: 'up', method: 'GET', href: 'https://api.sandbox.paypal.com/v2/payments/captures/CAP1' },
    ],
    ...overrides,
  };
}
