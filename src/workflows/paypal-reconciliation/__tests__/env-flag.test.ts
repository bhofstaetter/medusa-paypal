import { describe, expect, it } from 'vitest';

import { flagOf } from '../env-flag';

describe('flagOf', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    [' ', undefined],
    ['true', true],
    [' false ', false],
  ])('reads %j as %j', (raw, expected) => {
    expect(flagOf('X', raw)).toBe(expected);
  });

  it.each(['False', '0', 'no', 'TRUE'])('rejects %j with the variable name', (raw) => {
    expect(() => flagOf('PAYPAL_AUTO_CAPTURE', raw)).toThrow('PAYPAL_AUTO_CAPTURE must be empty');
  });
});
