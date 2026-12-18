import { describe, expect, it } from 'vitest';

import { pickedOf, selectionOf } from '../lib/order-fields';

describe('pickedOf', () => {
  it.each([
    ['a null part', { a: null }],
    ['a number', { a: 5 }],
    ['a string that has an index of the selected name', { a: 'xyz' }],
  ])('selects nothing below %s', (_name, value) => {
    expect(pickedOf(value, selectionOf(['a.0']))).toBeUndefined();
  });

  it('selects the named parts of nested objects and arrays', () => {
    const order = { a: { b: 1, c: 2 }, d: [{ e: 1, f: 2 }, { f: 3 }] };

    expect(pickedOf(order, selectionOf(['a.b', 'd.e']))).toEqual({ a: { b: 1 }, d: [{ e: 1 }, {}] });
  });
});
