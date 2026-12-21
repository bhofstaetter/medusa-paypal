import { z } from '@medusajs/framework/zod';
import { describe, expect, it } from 'vitest';

import { listOf, listed, optionalText, present, primitiveOf, readable } from '../lib/answer';

const Answer = readable(z.object({ id: z.string(), links: listed(z.string()) }));
const UNREADABLE = 'PayPal answered in a form the plugin cannot read';

describe('readable', () => {
  it.each([{ id: 'ORDER1' }, { id: 'ORDER1', links: null }, { id: 'ORDER1', links: 7 }])(
    'hands on %j as PayPal sent it',
    (answer) => {
      expect(Answer.parse(answer)).toBe(answer);
    },
  );

  it.each([null, undefined, {}, { id: 7 }, { id: 'ORDER1', links: [7] }, 7])(
    'rejects %j, which lacks a field its schema asks for',
    (answer) => {
      expect(Answer.safeParse(answer).success).toBe(false);
    },
  );
});

describe('listOf', () => {
  it.each([null, undefined])('reads %j as an empty list', (list) => {
    expect(listOf(list)).toEqual([]);
  });

  it('refuses a value that is no list', () => {
    expect(() => listOf({ length: undefined })).toThrow(UNREADABLE);
  });
});

describe('present', () => {
  it('returns a value that is there', () => {
    expect(present(0)).toBe(0);
  });

  it.each([null, undefined])('refuses %j', (value) => {
    expect(() => present(value)).toThrow(UNREADABLE);
  });
});

describe('optionalText', () => {
  it.each([
    ['medusa-refund', 'medusa-refund'],
    [null, undefined],
    [undefined, undefined],
  ])('reads %j as %j', (value, text) => {
    expect(optionalText(value)).toBe(text);
  });

  it('refuses a number', () => {
    expect(() => optionalText(7)).toThrow(UNREADABLE);
  });
});

describe('primitiveOf', () => {
  it.each<[unknown, number]>([
    ['2026-01-05T12:00:00Z', Date.UTC(2026, 0, 5, 12)],
    [['2026-01-05T12:00:00Z'], Date.UTC(2026, 0, 5, 12)],
    [1000, 1000],
    [true, 1],
    [null, 0],
    ['soon', Number.NaN],
    [undefined, Number.NaN],
  ])('gives a Date the same time for %j as the value itself', (value, time) => {
    expect(new Date(primitiveOf(value)).getTime()).toBe(time);
  });
});
