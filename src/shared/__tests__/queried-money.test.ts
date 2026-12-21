import { createRequire } from 'node:module';
import { join } from 'node:path';

import { BigNumber, MathBN } from '@medusajs/framework/utils';
import type { MathBN as MathBNClass } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { describe, expect, it } from 'vitest';

import { QueriedMoney } from '../queried-money';

const Utils = z.object({
  BigNumber: z.custom<typeof BigNumber>((value) => typeof value === 'function'),
  MathBN: z.custom<typeof MathBNClass>((value) => typeof value === 'function'),
});

function secondCopyOfMedusaUtils() {
  const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
  for (const path of Object.keys(nodeRequire.cache)) {
    Reflect.deleteProperty(nodeRequire.cache, path);
  }
  return Utils.parse(nodeRequire('@medusajs/framework/utils'));
}

const otherCopy = secondCopyOfMedusaUtils();

describe('QueriedMoney', () => {
  it('loads a real second copy of the money classes for the cases below', () => {
    expect([
      new otherCopy.BigNumber('19.99') instanceof BigNumber,
      otherCopy.MathBN.convert('19.99') instanceof MathBN.convert(0).constructor,
    ]).toEqual([false, false]);
  });

  it.each([
    ['a number', 19.99],
    ['a decimal string', '19.99'],
    ['a raw value', { value: '19.99', precision: 20 }],
    ['a BigNumber', new BigNumber('19.99')],
    ['a bignumber.js instance', MathBN.convert('19.99')],
    ['a BigNumber of a second copy of @medusajs/utils', new otherCopy.BigNumber('19.99')],
    ['a bignumber.js instance of a second copy', otherCopy.MathBN.convert('19.99')],
  ])('accepts %s unchanged, and MathBN computes with it', (_name, value) => {
    const money = QueriedMoney.parse(value);

    expect(money).toEqual(value);
    expect([MathBN.convert(money).toFixed(), MathBN.sum(money, 0.01).toFixed(), MathBN.eq(money, 19.99)]).toEqual([
      '19.99',
      '20',
      true,
    ]);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['text', 'abc'],
    ['an empty string', ''],
    ['an empty object', {}],
    ['a date', new Date(0)],
    ['an empty array', []],
    ['an array that reads as a number', [5]],
    ['a boxed number', Object(5)],
    ['an object that only claims to be a bignumber.js instance', { _isBigNumber: true }],
    ['an object that only holds a bignumber.js instance', { bigNumber: MathBN.convert(5) }],
  ])('rejects %s', (_name, value: unknown) => {
    expect(QueriedMoney.safeParse(value).success).toBe(false);
  });
});
