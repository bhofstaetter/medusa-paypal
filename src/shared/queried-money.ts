import type { BigNumberInput, BigNumberValue, IBigNumber } from '@medusajs/framework/types';
import { BigNumber, MathBN } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type BigNumberJS = NonNullable<IBigNumber['bigNumber']>;

// bignumber.js is no dependency of this plugin; BigNumber.isBigNumber of bignumber.js tests this same flag
const BigNumberJSInstance = z.custom<BigNumberJS>(
  (value) => typeof value === 'object' && value !== null && Reflect.get(value, '_isBigNumber') === true,
);

function isNumeric(value: string): boolean {
  try {
    return !MathBN.convert(value).isNaN();
  } catch {
    return false;
  }
}

export const QueriedMoney: z.ZodType<BigNumberInput> = z.union([
  z.number(),
  z.string().refine(isNumeric),
  z.instanceof(BigNumber),
  BigNumberJSInstance,
  z.looseObject({ value: z.union([z.string(), z.number()]) }),
]);

// query.graph reads an enum column as its string value and money in every form of BigNumberInput
export type QueriedRow<T> = {
  [K in keyof T]: T[K] extends string ? string : T[K] extends BigNumberValue ? BigNumberInput : T[K];
};

export type Nullish<T> = { [K in keyof T]?: T[K] | null };
