import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { IEventBusModuleService, Logger } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, expect, vi } from 'vitest';

import { specViolations } from './__tests__/paypal-spec';
import { breakdownOf, recordedBody, recordedCapture, recordedEvent } from './__tests__/recorded';
import { authorizationOf, captureOf, errorBody, orderOf } from './__tests__/unrecordable';
import { PayPalProviderService } from './lib/service';
import { reconcileRequestOf, requiresManualAction, webhookActionResultOf } from './lib/webhook';
import type { WebhookEvent } from './lib/webhook';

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
} from './__tests__/recorded';
export {
  TRANSACTION_SEARCH_NOT_PERMITTED,
  VERIFIED,
  authorizationOf,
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
export const notStringMatching = (pattern: RegExp | string): unknown => expect.not.stringMatching(pattern);

export const bodyOf = (call: Call | undefined): unknown => JSON.parse(call?.body ?? '');

const text = z.string().optional();
const sentUnit = z.looseObject({
  custom_id: text,
  amount: z
    .looseObject({ currency_code: text, value: text, breakdown: z.looseObject({ item_total: z.unknown() }).optional() })
    .optional(),
  items: z.array(z.looseObject({ name: text, quantity: text })).optional(),
  shipping: z
    .looseObject({
      name: z.looseObject({ full_name: z.string() }).optional(),
      address: z.looseObject({ country_code: text, admin_area_1: text }).optional(),
    })
    .optional(),
});
const sentOrderSchema = z.looseObject({
  intent: text,
  payment_source: z
    .looseObject({
      paypal: z.looseObject({ experience_context: z.looseObject({ shipping_preference: text }) }),
    })
    .optional(),
  purchase_units: z.tuple([sentUnit], sentUnit),
});

export const sentField = (call: Call | undefined, field: string): unknown =>
  z.record(z.string(), z.unknown()).parse(bodyOf(call))[field];

export const sentOrderBodyOf = (call: Call | undefined) => sentOrderSchema.parse(bodyOf(call));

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
    const reply =
      typeof route === 'function' ? await route(call) : (route ?? { status: 500, body: errorBody('NO_ROUTE') });
    violations.push(...specViolations({ ...call, status: reply.status ?? 200, reply: reply.body }));
    return new Response(reply.body === undefined ? undefined : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      ...(reply.headers === undefined ? {} : { headers: reply.headers }),
    });
  });
  return calls;
}

type ServiceOptions = {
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
  const logged: string[] = [];
  const emitted: { name: string; data: unknown }[] = [];
  const log = (message: string) => {
    logged.push(message);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only the logger methods used by the service
  const logger = { error: log, warn: log, info: log } as unknown as Logger;
  const eventBus = {
    emit: (message: { name: string; data: unknown }) => {
      if (failingEventBus) {
        return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'event bus down'));
      }
      emitted.push(message);
      return Promise.resolve();
    },
  };
  const service = new PayPalProviderService(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only emit of the event bus
    { logger, event_bus: eventBus as unknown as IEventBusModuleService, paymentSessionService },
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
