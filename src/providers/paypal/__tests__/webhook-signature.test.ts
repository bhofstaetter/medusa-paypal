import { describe, expect, it } from 'vitest';

import { isJson } from '../lib/webhook-signature';

describe('isJson', () => {
  it.each([
    ['{"a":1}', true],
    ['[]', true],
    ['null', true],
    ['{"a":', false],
    ['not json', false],
    ['', false],
  ])('answers %j with %s', (text, json) => {
    expect(isJson(text)).toBe(json);
  });
});
