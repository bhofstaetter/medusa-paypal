import { Console } from 'node:console';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { logger } from '@medusajs/framework/logger';
import type { EventBusTypes } from '@medusajs/framework/types';
import { MedusaError, createMedusaContainer } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { service as LocalEventBusService } from '@medusajs/medusa/event-bus-local';
import { afterEach, expect, vi } from 'vitest';

import { specViolations } from './__tests__/paypal-spec';
import { breakdownOf, recordedBody, recordedCapture, recordedEvent } from './__tests__/recorded';
import { authorizationOf, captureOf, errorBody, orderOf, transactionOf } from './__tests__/unrecordable';
import { PayPalProviderService } from './lib/service';
import type { PayPalEnvironment } from './lib/types';
import { reconcileRequestOf, requiresManualAction, webhookActionResultOf } from './lib/webhook';
import type { WebhookEvent } from './lib/webhook';

export { PayPalProviderService } from './lib/service';
export { specViolations } from './__tests__/paypal-spec';
export {
  breakdownOf,
  recordedBody,
  recordedCapture,
  recordedEvent,
  recordedOrder,
  recordedRefund,
  recordedReply,
  recordedSearchPage,
  recording,
  recordingNames,
} from './__tests__/recorded';
export {
  TRANSACTION_SEARCH_NOT_PERMITTED,
  VERIFIED,
  authorizationOf,
  brokenAt,
  captureOf,
  disputeOutcomeOf,
  orderOf,
  refundOf,
  transactionOf,
} from './__tests__/unrecordable';

const LIB_DIR = join(__dirname, 'lib');
const EVENT_TYPE_LITERAL = /'([A-Z][A-Z_]*(?:\.[A-Z][A-Z_]*)+)'/g;

function isActedOnByName(eventType: string): boolean {
  const capture = recordedEvent('PAYMENT.CAPTURE.COMPLETED');
  const event: WebhookEvent = {
    ...capture,
    event_type: eventType,
    resource: { ...capture.resource, purchase_units: [capture.resource] },
  };
  return (
    requiresManualAction(event) ||
    reconcileRequestOf(event) !== undefined ||
    webhookActionResultOf(event).data !== undefined
  );
}

export function handledEventTypes(): Set<string> {
  const named = readdirSync(LIB_DIR).flatMap((file) =>
    [...readFileSync(join(LIB_DIR, file), 'utf8').matchAll(EVENT_TYPE_LITERAL)].map(([, type]) => type ?? ''),
  );
  return new Set(named.filter(isActedOnByName));
}

export type Call = { method: string; path: string; headers: Record<string, string>; body: string | undefined };
export const objectContaining = (shape: object): unknown => expect.objectContaining(shape);
export const stringContaining = (text: string): unknown => expect.stringContaining(text);
export const stringMatching = (pattern: RegExp | string): unknown => expect.stringMatching(pattern);

export const anyString = (): unknown => expect.any(String);

type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };
type Route = Reply | ((call: Call) => Reply | Promise<Reply>);

const BASE_URL = 'https://api-m.sandbox.paypal.com';

let violations: string[] = [];

afterEach(() => {
  const found = violations;
  violations = [];
  if (found.length > 0) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `PayPal spec violations:\n${found.join('\n')}`);
  }
});

export function mockPayPal(routes: Record<string, Route>, { specChecked = true } = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = url.slice(BASE_URL.length);
    const call = callOf(path, init);
    if (path === '/v1/oauth2/token') {
      return new Response(JSON.stringify(recordedBody('order-created', 'token')));
    }
    calls.push(call);
    const route = routes[`${call.method} ${path}`];
    const reply =
      typeof route === 'function' ? await route(call) : (route ?? { status: 500, body: errorBody('NO_ROUTE') });
    if (specChecked) {
      violations.push(...specViolations({ ...call, status: reply.status ?? 200, reply: reply.body }));
    }
    return responseOf(reply);
  });
  return calls;
}

function callOf(path: string, init: RequestInit): Call {
  return {
    method: init.method ?? 'GET',
    path,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: typeof init.body === 'string' ? init.body : undefined,
  };
}

function responseOf(reply: Reply): Response {
  return new Response(reply.body === undefined ? undefined : JSON.stringify(reply.body), {
    status: reply.status ?? 200,
    ...(reply.headers === undefined ? {} : { headers: reply.headers }),
  });
}

type Emitted = Omit<EventBusTypes.Event, 'metadata'>;

function localEventBusOf(emitted: Emitted[], failing = false) {
  const eventBus = new LocalEventBusService(
    Object.assign(createMedusaContainer(), { logger }),
    {},
    { scope: 'internal' },
  );
  eventBus.subscribe('*', ({ metadata: _addedByTheBus, ...event }) => Promise.resolve(void emitted.push(event)));
  return failing
    ? Object.assign(eventBus, {
        emit: () => Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'event bus down')),
      })
    : eventBus;
}

const LOG_LINE = z.object({ message: z.string() });
const LOGGED_BY_THE_EVENT_BUS = /^Processing \S+ which has \d+ subscribers$/;
let logsOfTest: string[][] = [];

afterEach(() => {
  logsOfTest = [];
});

const loggerOutput = new Console(
  new Writable({
    decodeStrings: false,
    write: (line: string, _encoding, done) => {
      const { message } = LOG_LINE.parse(JSON.parse(line));
      if (!LOGGED_BY_THE_EVENT_BUS.test(message)) {
        logsOfTest.forEach((logged) => logged.push(message));
      }
      done();
    },
  }),
);

function readLoggerOutput(): string[] {
  const logged: string[] = [];
  logsOfTest.push(logged);
  vi.stubGlobal('console', loggerOutput);
  return logged;
}

type ServiceOptions = {
  environment?: PayPalEnvironment;
  auto_capture?: boolean;
  retrieve_fields?: string[];
  brand_name?: string;
  soft_descriptor?: string;
  disable_funding?: string[];
  return_url?: string;
  cancel_url?: string;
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
    list: (filters: { id: string }, config: unknown) => {
      sessionLookups.push([filters, config]);
      if (failingSessionLookup) {
        return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'database down'));
      }
      return Promise.resolve(missingSessions.includes(filters.id) ? [] : [{ id: filters.id }]);
    },
    update: (data: unknown) => {
      if (failingSessionWrite) {
        return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'database down'));
      }
      sessionWrites.push(data);
      return Promise.resolve(data);
    },
  };
  const logged = readLoggerOutput();
  const emitted: Emitted[] = [];
  const service = new PayPalProviderService(
    { logger, event_bus: localEventBusOf(emitted, failingEventBus), paymentSessionService },
    { client_id: 'id', client_secret: 'secret', webhook_id: 'WH1', ...providerOptions },
  );
  return { service, logged, emitted, sessionLookups, sessionWrites };
}

const SESSION_ORDER_ID = 'ORDER1';

export function sessionData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: 'payses_1',
    paypal_order_id: SESSION_ORDER_ID,
    intent: 'AUTHORIZE',
    currency_code: 'EUR',
    amount: '10.50',
    status: 'CREATED',
    authorization_id: null,
    capture_id: null,
    ...overrides,
  };
}

export { errorBody } from './__tests__/unrecordable';

export function order(status: string, payments?: object) {
  const recorded = orderOf(status);
  const [unit] = recorded.purchase_units;
  const { payments: _recordedPayments, ...unitWithoutPayments } = unit ?? {};
  return {
    ...recorded,
    id: SESSION_ORDER_ID,
    purchase_units: [{ ...unitWithoutPayments, ...(payments === undefined ? {} : { payments }) }],
  };
}

export const capturedPayments = { captures: [captureOf('COMPLETED')] };
export const capturedOrderRoute = (...refunds: object[]) => ({
  [`GET /v2/checkout/orders/${SESSION_ORDER_ID}`]: { body: order('COMPLETED', { ...capturedPayments, refunds }) },
});

export const receivableBreakdown = breakdownOf(recordedCapture('COMPLETED'));
export { convertedReceivableBreakdown } from './__tests__/unrecordable';
export const feeCapture = (breakdown: object = receivableBreakdown) => ({
  ...captureOf('COMPLETED'),
  seller_receivable_breakdown: breakdown,
});
export const payableBreakdown = breakdownOf(recordedBody('authorize-capture-refund', 'refund'));

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTHORIZATION_VALIDITY_DAYS = 29;

export const payPalTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function authorizationAged(id: string, ageDays: number, status = 'CREATED') {
  const createdAt = Date.now() - ageDays * DAY_MS;
  return {
    ...authorizationOf(status),
    id,
    status,
    create_time: payPalTime(createdAt),
    expiration_time: payPalTime(createdAt + AUTHORIZATION_VALIDITY_DAYS * DAY_MS),
  };
}

export const authorizedPayments = { authorizations: [authorizationAged('AUTH1', 0)] };

// The recorded refund without the custom_id the plugin sets: a refund made in PayPal's dashboard carries none
export function payPalRefund(overrides: Record<string, unknown> = {}) {
  const { custom_id: _medusaMarker, ...refund } = recordedBody<Record<string, unknown>>(
    'authorize-capture-refund',
    'refund',
  );
  return { ...refund, ...overrides };
}

export const searchRouteOf = (start: string, end: string, page = 1) =>
  `GET /v1/reporting/transactions?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=${page}`;

export const transactionRowAt = (time: Date, code: string, status: string, info: Record<string, unknown> = {}) => ({
  transaction_info: {
    ...transactionOf(code, status),
    transaction_id: 'TX1',
    transaction_initiation_date: time.toISOString(),
    transaction_updated_date: time.toISOString(),
    transaction_amount: { currency_code: 'EUR', value: '10.00' },
    ...info,
  },
});

export const outcomesOf = (logs: string[]) =>
  logs.map((entry) => entry.match(/ALERT reconciliation (\S+)/)?.[1] ?? entry.split(' ')[0]);
