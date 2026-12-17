import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { MedusaError } from '@medusajs/framework/utils';

import type { Exchange } from './recorder/sanitize';

// Answers recorded from the PayPal sandbox (pnpm fixtures:record, see docs/contributing.md). Tests take PayPal's
// payloads from here; states the sandbox cannot produce live in unrecordable.ts.
const DIR = join(__dirname, 'recordings');

const cache = new Map<string, Exchange[]>();

export const recordingNames = () =>
  readdirSync(DIR)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length));

export function recording(name: string): Exchange[] {
  let exchanges = cache.get(name);
  if (!exchanges) {
    const parsed: { exchanges: Exchange[] } = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'));
    exchanges = parsed.exchanges;
    cache.set(name, exchanges);
  }
  return exchanges;
}

export function exchange(name: string, step: string): Exchange {
  const found = recording(name).find((candidate) => candidate.name === step);
  if (!found) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Recording ${name} has no step "${step}"`);
  }
  return found;
}

// A fresh copy, so a test may change it without touching other tests
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the PayPal shape it reads
export function recordedBody<T>(name: string, step: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a recording holds the PayPal answer of that step
  return structuredClone(exchange(name, step).response.body) as T;
}

// The recorded answer as a mockPayPal route
export function recordedReply(name: string, step: string) {
  const { response } = exchange(name, step);
  return {
    status: response.status,
    headers: response.headers,
    ...(response.body === undefined ? {} : { body: structuredClone(response.body) }),
  };
}
