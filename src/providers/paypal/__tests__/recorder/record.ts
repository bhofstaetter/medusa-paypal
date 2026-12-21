import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { PayPalClient } from '../../lib/paypal-client';
import { PayPalProviderService } from '../../lib/service';
import { approveAsBuyer } from './approve';
import { requiredEnv } from './required-env';
import { Sanitizer } from './sanitize';
import type { Exchange } from './sanitize';

const RECORDINGS_DIR = join(__dirname, '..', 'recordings');
const SANDBOX = 'https://api-m.sandbox.paypal.com';
const KEPT_REQUEST_HEADERS = ['content-type', 'paypal-request-id', 'prefer', 'paypal-mock-response'];
const KEPT_RESPONSE_HEADERS = ['paypal-debug-id', 'retry-after'];

const ApprovalStatus = z.looseObject({ status: z.string().exactOptional() }) satisfies z.ZodType<{ status?: string }>;
const RecordedEvent = z.looseObject({
  id: z.string(),
  event_type: z.string(),
  resource: z
    .looseObject({
      id: z.string().exactOptional(),
      supplementary_data: z
        .looseObject({ related_ids: z.record(z.string(), z.string()).exactOptional() })
        .exactOptional(),
    })
    .exactOptional(),
}) satisfies z.ZodType<WebhookEvent>;
const RecordedEvents = z.looseObject({ events: z.array(RecordedEvent).exactOptional() });

const pick = (headers: Headers, names: string[]) =>
  Object.fromEntries(names.flatMap((name) => (headers.has(name) ? [[name, headers.get(name) ?? '']] : [])));

const parsed = (text: string | undefined): unknown => {
  if (text === undefined || text === '') {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

type StepOptions = {
  mockResponse?: object;
  // Shrinks a long answer before it is stored, e.g. a Transaction Search page of the whole account to one row per kind
  keep?: (body: unknown) => unknown;
  // Records the access token request too, which every other step leaves out
  token?: boolean;
};

export type Scenario = {
  // A sandbox client with the plugin's own request code and limits
  client: PayPalClient;
  // Random per run, so PayPal does not replay answers stored for the request ids of an earlier run
  sessionId: (placeholder: string) => string;
  // Records every PayPal request fn makes under this name ("name #2" for the second one)
  step: <T>(name: string, fn: () => Promise<T>, options?: StepOptions) => Promise<T>;
  // Requests that do not belong into the recording, e.g. searching the webhook event list
  quietly: <T>(fn: () => Promise<T>) => Promise<T>;
  // choose: CSS selector of the funding source radio on PayPal's page
  approve: (orderId: string, choose?: string) => Promise<void>;
  alias: (real: string, placeholder: string) => void;
};

type ActiveStep = { name: string; count: number } & StepOptions;
type StepState = { current: ActiveStep | undefined };

function exchangeOf(
  active: ActiveStep,
  sent: { url: string; init: RequestInit | undefined; headers: Headers },
  answer: { response: Response; text: string },
): Exchange {
  const { url, init, headers } = sent;
  const { response, text } = answer;
  return {
    name: active.count === 1 ? active.name : `${active.name} #${active.count}`,
    request: {
      method: init?.method ?? 'GET',
      path: url.slice(SANDBOX.length),
      headers: pick(headers, KEPT_REQUEST_HEADERS),
      ...(typeof init?.body === 'string' ? { body: parsed(init.body) } : {}),
    },
    response: {
      status: response.status,
      headers: pick(response.headers, KEPT_RESPONSE_HEADERS),
      ...(text === '' ? {} : { body: active.keep ? active.keep(parsed(text)) : parsed(text) }),
    },
  };
}

function isRecordedRequest(active: ActiveStep | undefined, url: string): active is ActiveStep {
  return !(!active || (url.endsWith('/v1/oauth2/token') && !active.token) || !url.startsWith(SANDBOX));
}

function recordingFetch(realFetch: typeof fetch, exchanges: Exchange[], state: StepState): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const active = state.current;
    const headers = new Headers(init?.headers);
    if (active?.mockResponse) {
      headers.set('PayPal-Mock-Response', JSON.stringify(active.mockResponse));
    }
    const response = await realFetch(input, { ...init, headers });
    if (!isRecordedRequest(active, url)) {
      return response;
    }
    const text = await response.text();
    active.count += 1;
    exchanges.push(exchangeOf(active, { url, init, headers }, { response, text }));
    return new Response(text === '' ? null : text, { status: response.status, headers: response.headers });
  };
}

function approvedOrderCheck(scenario: Scenario, orderId: string) {
  return async () =>
    (
      await scenario.quietly(() =>
        scenario.client.request('get order', 'GET', `/v2/checkout/orders/${orderId}`, {
          schema: ApprovalStatus,
        }),
      )
    ).status === 'APPROVED';
}

function scenarioOf(
  name: string,
  client: PayPalClient,
  { exchanges, aliases, state }: { exchanges: Exchange[]; aliases: Record<string, string>; state: StepState },
): Scenario {
  const scenario: Scenario = {
    client,
    sessionId: (placeholder) => {
      const real = `payses_rec${randomBytes(8).toString('hex')}`;
      aliases[real] = placeholder;
      return real;
    },
    step: async (stepName, fn, options = {}) => {
      if (exchanges.some((exchange) => exchange.name === stepName)) {
        throw new MedusaError(MedusaError.Types.INVALID_DATA, `Step "${stepName}" is recorded twice in ${name}`);
      }
      state.current = { name: stepName, count: 0, ...options };
      try {
        return await fn();
      } finally {
        state.current = undefined;
      }
    },
    quietly: async (fn) => {
      const outer = state.current;
      state.current = undefined;
      try {
        return await fn();
      } finally {
        state.current = outer;
      }
    },
    approve: async (orderId, choose) => {
      const isApproved = approvedOrderCheck(scenario, orderId);
      await approveAsBuyer(orderId, isApproved, choose);
      await poll(async () => ((await isApproved()) ? true : undefined), 30_000);
    },
    alias: (real, placeholder) => {
      aliases[real] = placeholder;
    },
  };
  return scenario;
}

// Runs one scenario against the PayPal sandbox and writes its sanitized recording to recordings/<name>.json
export async function recordScenario(
  name: string,
  run: (scenario: Scenario) => Promise<void>,
  // PayPal's static samples keep their times, they do not change between recordings
  { keepTimes = false } = {},
): Promise<Exchange[]> {
  // No retries: a recorded error answer is one exchange
  const client = new PayPalClient(requiredEnv('PAYPAL_CLIENT_ID'), requiredEnv('PAYPAL_CLIENT_SECRET'), 'sandbox', {
    timeoutMs: 30_000,
    retries: 0,
  });
  const exchanges: Exchange[] = [];
  // The provider tests' webhook id
  const aliases: Record<string, string> = process.env['PAYPAL_WEBHOOK_ID']
    ? { [process.env['PAYPAL_WEBHOOK_ID']]: 'WH1' }
    : {};
  const realFetch = globalThis.fetch;
  const state: StepState = { current: undefined };
  globalThis.fetch = recordingFetch(realFetch, exchanges, state);
  const scenario = scenarioOf(name, client, { exchanges, aliases, state });
  try {
    await run(scenario);
  } finally {
    globalThis.fetch = realFetch;
  }
  const recording = new Sanitizer(aliases, { keepTimes }).sanitize(exchanges);
  mkdirSync(RECORDINGS_DIR, { recursive: true });
  writeFileSync(
    join(RECORDINGS_DIR, `${name}.json`),
    `${JSON.stringify({ scenario: name, exchanges: recording }, null, 2)}\n`,
  );
  return recording;
}

// Expected failures are part of a recording; the plugin's client throws on them
export async function settled<T>(promise: Promise<T>): Promise<T | Error> {
  try {
    return await promise;
  } catch (error) {
    return error instanceof Error ? error : new MedusaError(MedusaError.Types.UNEXPECTED_STATE, String(error));
  }
}

async function poll<T>(read: () => Promise<T | undefined>, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling PayPal until the state appears
    const found = await read();
    if (found !== undefined) {
      return found;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling PayPal until the state appears
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'PayPal did not reach the expected state in time');
}

const ignore = async () => {};
const log = () => {};

// The plugin's provider against the sandbox, for the requests whose body the provider builds (create order, update)
export function sandboxService(options: {
  auto_capture: boolean;
  brand_name?: string;
  soft_descriptor?: string;
  return_url?: string;
  cancel_url?: string;
}) {
  const container = {
    logger: { error: log, warn: log, info: log },
    event_bus: { emit: ignore },
    paymentSessionService: {
      list: ({ id }: { id: string }) => Promise.resolve([{ id }]),
      update: (data: unknown) => Promise.resolve(data),
    },
  };
  return new PayPalProviderService(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only what the provider calls
    container as unknown as ConstructorParameters<typeof PayPalProviderService>[0],
    {
      client_id: requiredEnv('PAYPAL_CLIENT_ID'),
      client_secret: requiredEnv('PAYPAL_CLIENT_SECRET'),
      environment: 'sandbox',
      webhook_id: requiredEnv('PAYPAL_WEBHOOK_ID'),
      ...options,
    },
  );
}

type WebhookEvent = {
  id: string;
  event_type: string;
  resource?: { id?: string; supplementary_data?: { related_ids?: Record<string, string> } };
};

// Records PayPal's webhook events about these ids, read from the app's event list (GET /v1/notifications/webhooks-events)
// once PayPal has created all wanted types; steps are named "event <type>"
export async function recordEvents(
  scenario: Scenario,
  ids: string[],
  types: string[],
  since: Date,
): Promise<WebhookEvent[]> {
  const about = (event: WebhookEvent) =>
    ids.includes(event.resource?.id ?? '') ||
    Object.values(event.resource?.supplementary_data?.related_ids ?? {}).some((id) => ids.includes(id));
  const listed = await poll(async () => {
    const { events = [] } = await scenario.quietly(() =>
      scenario.client.request(
        'list webhook events',
        'GET',
        `/v1/notifications/webhooks-events?page_size=100&start_time=${since.toISOString().replace(/\.\d+Z$/, 'Z')}`,
        { schema: RecordedEvents },
      ),
    );
    const found = events.filter(about);
    return types.every((type) => found.some((event) => event.event_type === type)) ? found : undefined;
  }, 300_000);
  const recorded: WebhookEvent[] = [];
  for (const type of types) {
    const event = listed.find((candidate) => candidate.event_type === type);
    recorded.push(
      // oxlint-disable-next-line no-await-in-loop -- one recording, steps in order
      await scenario.step(`event ${type}`, () =>
        scenario.client.request('get webhook event', 'GET', `/v1/notifications/webhooks-events/${event?.id}`, {
          schema: RecordedEvent,
        }),
      ),
    );
  }
  return recorded;
}
