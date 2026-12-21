// Turns recorded sandbox exchanges into committed recordings: the repo is public, so ids, people and accounts are replaced
// by fixed placeholders, numbered in order of appearance, and times are moved to a fixed epoch keeping their distances.
// Re-recording the same scenario then changes only what PayPal changed.

type RecordedRequest = { method: string; path: string; headers: Record<string, string>; body?: unknown };
type RecordedResponse = { status: number; headers: Record<string, string>; body?: unknown };
export type Exchange = { name: string; request: RecordedRequest; response: RecordedResponse };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const EPOCH = Date.parse('2026-01-01T00:00:00Z');
const TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
// PayPal ids: orders, authorizations, captures, refunds and transactions are 17 characters, payer and merchant ids 13
const PAYPAL_ID =
  /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{17}\b|\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{13}\b/g;
const WEBHOOK_ID = /\bWH-[A-Z0-9]+-[A-Z0-9]+\b/g;
const DEBUG_ID = /^[0-9a-f]{12,14}$/;

const KIND_OF_KEY: Record<string, string> = {
  order_id: 'ORDER',
  authorization_id: 'AUTH',
  capture_id: 'CAP',
  refund_id: 'REF',
  transaction_id: 'TX',
  paypal_reference_id: 'TX',
  payer_id: 'PAYER',
  account_id: 'PAYER',
  paypal_account_id: 'PAYER',
  merchant_id: 'MERCHANT',
  debug_id: 'debug',
};
const KIND_OF_ARRAY: Record<string, string> = { authorizations: 'AUTH', captures: 'CAP', refunds: 'REF' };
const KIND_OF_RESOURCE: Record<string, string> = {
  'checkout-order': 'ORDER',
  authorization: 'AUTH',
  capture: 'CAP',
  refund: 'REF',
};
const KIND_OF_PATH: [RegExp, string][] = [
  [/^\/v2\/checkout\/orders(\/[^/?]+)?$/, 'ORDER'],
  [/^\/v2\/checkout\/orders\/[^/]+\/(authorize|capture)$/, 'ORDER'],
  [/^\/v2\/payments\/authorizations\/[^/]+\/capture$/, 'CAP'],
  [/^\/v2\/payments\/authorizations\/[^/]+\/(reauthorize|void)$/, 'AUTH'],
  [/^\/v2\/payments\/captures\/[^/]+\/refund$/, 'REF'],
  [/^\/v2\/payments\/authorizations\/[^/]+$/, 'AUTH'],
  [/^\/v2\/payments\/captures\/[^/]+$/, 'CAP'],
  [/^\/v2\/payments\/refunds\/[^/]+$/, 'REF'],
];
const SEGMENT_KIND: Record<string, string> = {
  orders: 'ORDER',
  authorizations: 'AUTH',
  captures: 'CAP',
  refunds: 'REF',
};

// Personal and account data, replaced as a whole value
const FIXED: Record<string, string> = {
  given_name: 'John',
  surname: 'Doe',
  full_name: 'John Doe',
  address_line_1: 'Street 1',
  address_line_2: 'Floor 2',
  admin_area_1: 'State',
  admin_area_2: 'City',
  postal_code: '12345',
  national_number: '5550100',
  birth_date: '1990-01-01',
  payer_name: 'John Doe',
  alternate_full_name: 'John Doe',
  account_number: 'ACCOUNT1',
  access_token: 'token',
  app_id: 'APP-1',
  nonce: 'nonce1',
};

const isObject = (value: unknown): value is Record<string, Json> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class Sanitizer {
  private readonly replacements = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private epochShift: number | undefined;

  // Values the scenario chose itself, e.g. its random session id, and their placeholder
  constructor(
    aliases: Record<string, string> = {},
    private readonly options: { keepTimes?: boolean } = {},
  ) {
    for (const [real, placeholder] of Object.entries(aliases)) {
      this.replacements.set(real, placeholder);
    }
  }

  placeholderOf(real: string, kind: string): string {
    const known = this.replacements.get(real);
    if (known !== undefined) {
      return known;
    }
    const used = new Set(this.replacements.values());
    let next = (this.counters.get(kind) ?? 0) + 1;
    // Skip placeholders the scenario gave its own values, e.g. payses_1 for its session
    while (used.has(placeholderText(kind, next))) {
      next += 1;
    }
    this.counters.set(kind, next);
    const placeholder = placeholderText(kind, next);
    this.replacements.set(real, kind === 'WH' ? `WH-${next}` : placeholder);
    return this.replacements.get(real) ?? placeholder;
  }

  sanitize(exchanges: Exchange[]): Exchange[] {
    this.epochShift ??= this.options.keepTimes ? 0 : this.shiftOf(exchanges);
    // First pass learns ids from where they stand, the second replaces them everywhere, also inside links and texts
    for (const exchange of exchanges) {
      this.learnPath(exchange.request.path);
      this.learn(exchange.request.body, undefined);
      this.learnResponse(exchange);
    }
    return exchanges.map((exchange) => ({
      name: exchange.name,
      request: {
        method: exchange.request.method,
        path: this.text(exchange.request.path),
        headers: this.headers(exchange.request.headers),
        ...(exchange.request.body === undefined ? {} : { body: this.value(exchange.request.body, undefined) }),
      },
      response: {
        status: exchange.response.status,
        headers: this.headers(exchange.response.headers),
        ...(exchange.response.body === undefined ? {} : { body: this.value(exchange.response.body, undefined) }),
      },
    }));
  }

  private shiftOf(exchanges: Exchange[]): number {
    const times: number[] = [];
    const collect = (value: unknown) => {
      if (typeof value === 'string') {
        const parsed = parseTime(value);
        if (parsed !== undefined) {
          times.push(parsed);
        }
      } else if (Array.isArray(value)) {
        value.forEach(collect);
      } else if (isObject(value)) {
        Object.values(value).forEach(collect);
      }
    };
    for (const exchange of exchanges) {
      collect(exchange.request.body);
      collect(exchange.response.body);
    }
    return times.length === 0 ? 0 : EPOCH - Math.min(...times);
  }

  private learnPath(path: string) {
    const segments = path.split('?')[0]?.split('/') ?? [];
    segments.forEach((segment, index) => {
      const kind = SEGMENT_KIND[segments[index - 1] ?? ''];
      if (kind && /^[A-Z0-9]{17}$/.test(segment)) {
        this.placeholderOf(segment, kind);
      }
    });
  }

  private learnResponse({ request, response }: Exchange) {
    const body = response.body;
    if (isObject(body) && typeof body['id'] === 'string' && response.status < 300) {
      const pathname = request.path.split('?')[0] ?? '';
      const kind = KIND_OF_PATH.find(([pattern]) => pattern.test(pathname))?.[1];
      if (kind && /^[A-Z0-9]{17}$/.test(body['id'])) {
        this.placeholderOf(body['id'], kind);
      }
    }
    this.learn(body, undefined);
    const debugId = response.headers['paypal-debug-id'];
    if (debugId) {
      this.placeholderOf(debugId, 'debug');
    }
  }

  private learn(value: unknown, kind: string | undefined, parentKey?: string) {
    if (Array.isArray(value)) {
      value.forEach((item) => this.learn(item, kind, parentKey));
      return;
    }
    if (!isObject(value)) {
      return;
    }
    const resourceKind = resourceKindOf(value);
    this.learnOwnId(value, kind);
    for (const [key, child] of Object.entries(value)) {
      this.learnChild(key, child, parentKey, resourceKind);
    }
  }

  private learnOwnId(value: Record<string, unknown>, kind: string | undefined) {
    const id = value['id'];
    if (typeof id === 'string') {
      if (id.startsWith('WH-')) {
        this.placeholderOf(id, 'WH');
      } else if (kind) {
        this.placeholderOf(id, kind);
      } else if ('purchase_units' in value) {
        this.placeholderOf(id, 'ORDER');
      }
    }
  }

  private learnChild(key: string, child: unknown, parentKey: string | undefined, resourceKind: string | undefined) {
    if (typeof child === 'string' && KIND_OF_KEY[key]) {
      this.placeholderOf(child, KIND_OF_KEY[key]);
    } else if (typeof child === 'string' && key === 'email_address') {
      this.placeholderOf(child, parentKey === 'payee' ? 'merchant@' : 'buyer@');
    } else if (key === 'resource') {
      this.learn(child, resourceKind);
    } else {
      this.learn(child, KIND_OF_ARRAY[key], key);
    }
  }

  private headers(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [
        key,
        key === 'paypal-debug-id' ? this.text(value) : this.text(value),
      ]),
    );
  }

  private value(value: unknown, key: string | undefined): Json {
    if (Array.isArray(value)) {
      return value.map((item) => this.value(item, key));
    }
    if (isObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([childKey, child]) => [childKey, this.value(child, childKey)]),
      );
    }
    if (key === 'expires_in' && typeof value === 'number') {
      // The rest of a cached token's lifetime, different on every run; PayPal issues tokens for 9 hours
      return 32_400;
    }
    if (key === 'href' && typeof value === 'string' && value.includes('?')) {
      // PayPal lists the query parameters of links in a different order on every answer
      const [base, query] = value.split('?');
      return this.text(
        `${base}?${new URLSearchParams([...new URLSearchParams(query)].toSorted(([a], [b]) => a.localeCompare(b)))}`,
      );
    }
    if (typeof value !== 'string') {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed JSON holds only JSON values
      return value as Json;
    }
    return this.stringValue(value, key);
  }

  private stringValue(value: string, key: string | undefined): string {
    if (key !== undefined && FIXED[key] !== undefined) {
      return FIXED[key];
    }
    if (key === 'name' && /\s/.test(value) && !/[_.]/.test(value)) {
      // A person or business name; error names such as UNPROCESSABLE_ENTITY have no blanks
      return 'John Doe';
    }
    if (key === 'debug_id' && DEBUG_ID.test(value)) {
      return this.placeholderOf(value, 'debug');
    }
    const time = this.time(value);
    return time ?? this.text(value);
  }

  private time(value: string): string | undefined {
    const match = TIME.exec(value);
    const parsed = parseTime(value);
    if (!match || parsed === undefined || !this.epochShift) {
      return match ? value : undefined;
    }
    const moved = new Date(parsed + this.epochShift).toISOString();
    const fraction = match[2] ?? '';
    const base =
      moved.slice(0, 19) + (fraction ? moved.slice(19, 19 + fraction.length).padEnd(fraction.length, '0') : '');
    return `${base}${utcZoneLike(match[3] ?? 'Z')}`;
  }

  // Replaces known values inside any text (links, summaries, request ids, query strings) and numbers unknown ids
  text(value: string): string {
    let result = value;
    for (const [real, placeholder] of [...this.replacements].toSorted(([a], [b]) => b.length - a.length)) {
      result = result.split(real).join(placeholder);
    }
    result = result.replace(WEBHOOK_ID, (id) => this.placeholderOf(id, 'WH'));
    // Random parts of request ids, e.g. the void's
    result = result.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) =>
      this.placeholderOf(id, 'uuid'),
    );
    // Medusa session ids of other shops on the same sandbox account, e.g. in Transaction Search rows
    result = result.replace(/\bpayses_[0-9A-Z]{26}\b/g, (id) => this.placeholderOf(id, 'payses_'));
    result = result.replace(PAYPAL_ID, (id) => this.placeholderOf(id, id.length === 13 ? 'PAYER' : 'ID'));
    // Dates inside query strings, such as the Transaction Search window
    return result.replace(/\d{4}-\d{2}-\d{2}T\d{2}(?::|%3A)\d{2}(?::|%3A)\d{2}(?:\.\d+)?(?:Z|[+-]\d{4})/g, (found) => {
      const decoded = found.replaceAll('%3A', ':');
      const moved = this.time(decoded) ?? decoded;
      return found.includes('%3A') ? moved.replaceAll(':', '%3A') : moved;
    });
  }
}

// Payer and merchant ids keep PayPal's format (13 of [2-9A-HJ-NP-Z]) so recordings stay valid against the spec
const ACCOUNT_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function resourceKindOf(value: Record<string, unknown>): string | undefined {
  return typeof value['resource_type'] === 'string' ? KIND_OF_RESOURCE[value['resource_type']] : undefined;
}

function placeholderText(kind: string, next: number): string {
  if (kind.endsWith('@')) {
    return `${kind.slice(0, -1)}${next === 1 ? '' : next}@example.com`;
  }
  if (kind === 'PAYER' || kind === 'MERCHANT') {
    return `${kind}${ACCOUNT_LETTERS[(next - 1) % ACCOUNT_LETTERS.length]}`.padEnd(13, 'Z');
  }
  return `${kind}${next}`;
}

// The moved time is UTC, written the way the original wrote its zone
function utcZoneLike(zone: string): string {
  if (zone === 'Z') {
    return 'Z';
  }
  return zone.includes(':') ? '+00:00' : '+0000';
}

function parseTime(value: string): number | undefined {
  const match = TIME.exec(value);
  if (!match) {
    return undefined;
  }
  const zone = match[3] === 'Z' ? 'Z' : `${match[3]?.slice(0, 3)}:${match[3]?.slice(-2)}`;
  const parsed = Date.parse(`${match[1]}${match[2] ?? ''}${zone}`);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// Patterns that must never reach a committed recording
export function leaksOf(text: string): string[] {
  const found: string[] = [];
  const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  found.push(...emails.filter((email) => !/^[a-z0-9]+@example\.com$/.test(email)).map((email) => `email ${email}`));
  found.push(...(text.match(/A21AA[A-Za-z0-9_-]{20,}/g) ?? []).map(() => 'access token'));
  found.push(
    ...(text.match(/Bearer [A-Za-z0-9._-]{8,}|Basic [A-Za-z0-9+/=]{16,}/g) ?? []).map(() => 'authorization header'),
  );
  // Client ids and secrets are 80 characters of base64url
  found.push(...(text.match(/[A-Za-z0-9_-]{60,}/g) ?? []).map((value) => `long token ${value.slice(0, 6)}...`));
  found.push(...(text.match(PAYPAL_ID) ?? []).map((id) => `PayPal id ${id}`));
  found.push(...(text.match(/WH-[A-Z0-9]{10,}-[A-Z0-9]{10,}/g) ?? []).map((id) => `webhook event id ${id}`));
  found.push(...(text.match(/"[0-9a-f]{12,14}"/g) ?? []).map((id) => `debug id ${id}`));
  return found;
}
