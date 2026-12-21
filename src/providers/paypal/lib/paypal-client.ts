import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { Token } from './response-schemas';
import type { PayPalEnvironment } from './types';

const BASE_URLS: Record<PayPalEnvironment, string> = {
  sandbox: 'https://api-m.sandbox.paypal.com',
  production: 'https://api-m.paypal.com',
};

const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

const AsString = z.coerce.string();

const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

// OAuth errors (token endpoint) name themselves in error, REST errors in name and details
const ErrorBody = z
  .looseObject({
    name: z.unknown().optional(),
    error: z.unknown().optional(),
    debug_id: z.union([
      z.string().nullish(),
      z.unknown().transform((value) => (value ? AsString.parse(value) : undefined)),
    ]),
    details: lenient(z.array(z.looseObject({ issue: z.unknown().optional() }).catch({}))),
  })
  .catch({});

type ErrorDetails = { debugId?: string | null | undefined; retryAfterMs?: number | undefined };

const MAX_RETRIES = 2;
const DEFAULT_LIMITS = { timeoutMs: REQUEST_TIMEOUT_MS, retries: MAX_RETRIES };
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 10_000;
const MIN_ATTEMPT_MS = 1000;

const ID_PATTERNS = {
  order: /^[A-Z0-9]{1,36}$/,
  payment: /^[A-Za-z0-9_-]{1,64}$/,
  webhook: /^[A-Za-z0-9_-]{1,50}$/,
};

export function pathId(kind: keyof typeof ID_PATTERNS, id: string): string {
  if (!ID_PATTERNS[kind].test(id)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal ${kind} id has an invalid format`);
  }
  return encodeURIComponent(id);
}

export class PayPalApiError extends MedusaError {
  readonly debugId: string | null | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    operation: string,
    readonly httpStatus: number,
    readonly paypalIssues: string[],
    { debugId, retryAfterMs }: ErrorDetails = {},
  ) {
    super(
      MedusaError.Types.UNEXPECTED_STATE,
      `PayPal ${operation} failed: ${httpStatus} ${paypalIssues.join(', ')}${debugId ? ` (debug id ${debugId})` : ''}`,
    );
    this.debugId = debugId;
    this.retryAfterMs = retryAfterMs;
  }

  hasIssue(...candidates: string[]): boolean {
    return this.paypalIssues.some((issue) => candidates.includes(issue));
  }
}

// PayPal answers 404 INVALID_RESOURCE_ID for an order it no longer knows, e.g. one the buyer never approved and PayPal
// let expire; a 404 without PayPal's issue (a proxy, an HTML page) says nothing about the order
export function isUnknownToPayPal(error: unknown): boolean {
  return (
    error instanceof PayPalApiError &&
    error.httpStatus === 404 &&
    error.hasIssue('INVALID_RESOURCE_ID', 'RESOURCE_NOT_FOUND')
  );
}

type RequestOptions = { body?: object | string; requestId?: string; representation?: boolean; retry?: boolean };

type Call = RequestOptions & { deadline: number };
type Retried = { operation: string; method: string; path: string; call: Call; idempotent: boolean };

export class PayPalClient {
  private readonly baseUrl: string;
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    environment: PayPalEnvironment,
    private readonly limits: { timeoutMs: number; retries: number; budgetMs?: number } = DEFAULT_LIMITS,
  ) {
    this.baseUrl = BASE_URLS[environment];
  }

  async request<S extends z.ZodType>(
    operation: string,
    method: string,
    path: string,
    { schema, ...options }: RequestOptions & { schema: S },
  ): Promise<z.output<S>> {
    const idempotent =
      method === 'GET' || options.retry === true || (method === 'POST' && options.requestId !== undefined);
    const call = { ...options, deadline: Date.now() + (this.limits.budgetMs ?? Infinity) };
    return this.requestWithRetries({ operation, method, path, call, idempotent }, schema, 0);
  }

  // Proves the credentials now: a cached token would outlive a revoked secret by hours
  async authenticate(): Promise<void> {
    this.token = undefined;
    await this.accessToken(Date.now() + (this.limits.budgetMs ?? Infinity));
  }

  private async requestWithRetries<S extends z.ZodType>(
    retried: Retried,
    schema: S,
    attempt: number,
  ): Promise<z.output<S>> {
    const { call, idempotent } = retried;
    try {
      return await this.requestOnce(retried, schema);
    } catch (error) {
      if (!idempotent || attempt >= this.limits.retries || !(error instanceof PayPalApiError) || !isRetryable(error)) {
        throw error;
      }
      const waitMs = Math.min(error.retryAfterMs ?? RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
      if (waitMs + MIN_ATTEMPT_MS > call.deadline - Date.now()) {
        throw error;
      }
      await sleep(waitMs);
      return this.requestWithRetries(retried, schema, attempt + 1);
    }
  }

  private async requestOnce<S extends z.ZodType>(retried: Retried, schema: S): Promise<z.output<S>> {
    try {
      return await this.sendAuthorized(retried, schema);
    } catch (error) {
      if (error instanceof PayPalApiError && error.httpStatus === 401 && retried.call.deadline > Date.now()) {
        this.token = undefined;
        return this.sendAuthorized(retried, schema);
      }
      throw error;
    }
  }

  private async sendAuthorized<S extends z.ZodType>(
    { operation, method, path, call }: Retried,
    schema: S,
  ): Promise<z.output<S>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken(call.deadline)}`,
      'Content-Type': 'application/json',
      ...(call.requestId ? { 'PayPal-Request-Id': call.requestId } : {}),
      ...(call.representation ? { Prefer: 'return=representation' } : {}),
    };
    const body = typeof call.body === 'string' ? call.body : JSON.stringify(call.body);
    const response = await this.send(operation, `${this.baseUrl}${path}`, { method, headers, body }, call.deadline);
    return checkedBody(operation, response, schema, await parseBody(operation, response));
  }

  private async accessToken(deadline: number): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) {
      return this.token.value;
    }
    const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const response = await this.send(
      'authentication',
      `${this.baseUrl}/v1/oauth2/token`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      },
      deadline,
    );
    const body = await parseBody('authentication', response);
    const { access_token, expires_in } = checkedBody('authentication', response, Token, body);
    this.token = { value: access_token, expiresAt: Date.now() + Number(expires_in) * 1000 - TOKEN_EXPIRY_MARGIN_MS };
    return access_token;
  }

  private async send(operation: string, url: string, init: RequestInit, deadline: number): Promise<Response> {
    const timeoutMs = Math.min(this.limits.timeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) {
      throw new PayPalApiError(operation, 0, ['CALL_BUDGET_EXHAUSTED']);
    }
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }).catch(() => {
      throw new PayPalApiError(operation, 0, ['NETWORK_ERROR']);
    });
    if (!response.ok) {
      const error = ErrorBody.parse(await parseBody(operation, response));
      const issues = error.details?.flatMap((detail) => (detail.issue ? [AsString.parse(detail.issue)] : [])) ?? [];
      throw new PayPalApiError(
        operation,
        response.status,
        issues.length > 0 ? issues : [AsString.parse(error.name ?? error.error ?? 'UNKNOWN')],
        {
          debugId: response.headers.get('PayPal-Debug-Id') ?? error.debug_id,
          retryAfterMs: retryAfterMsOf(response),
        },
      );
    }
    return response;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRetryable(error: PayPalApiError): boolean {
  const inProgress = error.httpStatus === 409 && error.hasIssue('PREVIOUS_REQUEST_IN_PROGRESS');
  return error.httpStatus === 0 || error.httpStatus === 429 || error.httpStatus >= 500 || inProgress;
}

function retryAfterMsOf(response: Response): number | undefined {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && response.headers.has('Retry-After') ? seconds * 1000 : undefined;
}

const detailsOf = (response: Response) => ({
  debugId: response.headers.get('PayPal-Debug-Id') ?? undefined,
  retryAfterMs: retryAfterMsOf(response),
});

async function parseBody(operation: string, response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text === '' ? '{}' : text);
  } catch {
    throw new PayPalApiError(operation, response.status, ['INVALID_JSON_RESPONSE'], detailsOf(response));
  }
}

function checkedBody<S extends z.ZodType>(operation: string, response: Response, schema: S, body: unknown) {
  const checked = schema.safeParse(body);
  if (!checked.success) {
    throw new PayPalApiError(operation, response.status, ['INVALID_RESPONSE_BODY'], detailsOf(response));
  }
  return checked.data;
}
