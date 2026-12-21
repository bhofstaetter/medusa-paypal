import type { BigNumberInput, BigNumberValue, IBigNumber } from '@medusajs/framework/types';
import { BigNumber, MathBN } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type BigNumberJS = NonNullable<IBigNumber['bigNumber']>;

// bignumber.js is no dependency of this plugin; MathBN.convert tests instanceof against the class it returns
const BIGNUMBER_JS_CLASS = MathBN.convert(0).constructor;

function isNumeric(value: unknown): boolean {
  try {
    return !MathBN.convert(String(value)).isNaN();
  } catch {
    return false;
  }
}

const BigNumberJSOfAnotherCopy = z.object({ _isBigNumber: z.literal(true) });

function isBigNumberJS(value: unknown): value is BigNumberJS {
  return value instanceof BIGNUMBER_JS_CLASS || (BigNumberJSOfAnotherCopy.safeParse(value).success && isNumeric(value));
}

const BigNumberJSInstance = z.custom<BigNumberJS>(isBigNumberJS);

const BigNumberOfAnotherCopy = z.object({ bigNumber: BigNumberJSInstance });

function isBigNumber(value: unknown): value is IBigNumber {
  return value instanceof BigNumber || (BigNumberOfAnotherCopy.safeParse(value).success && isNumeric(value));
}

export const QueriedMoney: z.ZodType<BigNumberInput> = z.union([
  z.number(),
  z.string().refine(isNumeric),
  z.custom<IBigNumber>(isBigNumber),
  BigNumberJSInstance,
  z.looseObject({ value: z.union([z.string(), z.number()]) }),
]);

type EnumColumnValue = string;

export type QueriedRow<T> = {
  [K in keyof T]: T[K] extends string ? EnumColumnValue : T[K] extends BigNumberValue ? BigNumberInput : T[K];
};

export type Nullish<T> = { [K in keyof T]?: T[K] | null | undefined };

export type Related<T, Row> = { [K in keyof T]: NonNullable<T[K]> extends readonly unknown[] ? Row[] : Row };
