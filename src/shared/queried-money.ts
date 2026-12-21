import type { BigNumberInput, BigNumberValue, IBigNumber } from '@medusajs/framework/types';
import { BigNumber, MathBN } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type BigNumberJS = NonNullable<IBigNumber['bigNumber']>;

// bignumber.js is no dependency of this plugin; MathBN.convert tests instanceof against the class it returns
const BIGNUMBER_JS_CLASS = MathBN.convert(0).constructor;

function isBigNumberJS(value: unknown): value is BigNumberJS {
  return value instanceof BIGNUMBER_JS_CLASS;
}

const BigNumberJSInstance = z.custom<BigNumberJS>(isBigNumberJS);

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
  z.custom<IBigNumber>((value) => value instanceof BigNumber),
  BigNumberJSInstance,
  z.looseObject({ value: z.union([z.string(), z.number()]) }),
]);

// query.graph reads an enum column as its string value and money in every form of BigNumberInput
export type QueriedRow<T> = {
  [K in keyof T]: T[K] extends string ? string : T[K] extends BigNumberValue ? BigNumberInput : T[K];
};

export type Nullish<T> = { [K in keyof T]?: T[K] | null | undefined };

export type Related<T, Row> = { [K in keyof T]: NonNullable<T[K]> extends readonly unknown[] ? Row[] : Row };
