import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

// PayPal payloads in tests come from recordings (recorded.ts) or, for states the sandbox cannot produce, from
// unrecordable.ts. This check finds the cheap-to-spot signs of a hand-written PayPal payload anywhere else.
const ROOT = join(__dirname, '..', '..', '..', '..');
const ALLOWED = new Set([
  'src/providers/paypal/__tests__/recorded.ts',
  'src/providers/paypal/__tests__/unrecordable.ts',
  'src/providers/paypal/__tests__/handwritten-payloads.test.ts',
  'src/providers/paypal/__tests__/recordings.test.ts',
]);
// Keys only PayPal's answers carry; a test that needs them reads a recording
const SIGNS: [string, RegExp][] = [
  ['Transaction Search row', /\btransaction_event_code:(?!\s*undefined)/],
  ['webhook signature answer', /\bverification_status:/],
  ['fee breakdown', /\bseller_(receivable|payable)_breakdown:\s*\{/],
  // a unit spread from a recorded order is fine
  ['order with purchase units', /\bpurchase_units:\s*\[\s*\{(?!\s*\.\.\.)/],
  ['payment list', /\b(captures|authorizations|refunds):\s*\[\s*\{\s*id:/],
  ['webhook event', /\bevent_type:\s*'(PAYMENT|CHECKOUT|CUSTOMER|RISK)\./],
];

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'recordings', 'recorder', 'spec'].includes(entry.name) ? [] : testFiles(path);
    }
    const isTest =
      /\.test\.tsx?$/.test(entry.name) || /^_testing\.ts$/.test(entry.name) || dir.endsWith('integration-tests');
    return isTest && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('hand-written PayPal payloads', () => {
  it('appear only in unrecordable.ts', () => {
    const found = [...testFiles(join(ROOT, 'src')), ...testFiles(join(ROOT, 'integration-tests'))].flatMap((path) => {
      const file = relative(ROOT, path);
      if (ALLOWED.has(file)) {
        return [];
      }
      return readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          SIGNS.filter(([, sign]) => sign.test(line)).map(([kind]) => `${file}:${index + 1} ${kind}`),
        );
    });

    expect(found).toEqual([]);
  });
});
