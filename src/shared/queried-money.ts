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

const BigNumberJSInstance = z.custom<BigNumberJS>((value) => value instanceof BIGNUMBER_JS_CLASS);

const BigNumberJSOfAnotherCopy = z
  .custom<unknown>((value) => z.object({ _isBigNumber: z.literal(true) }).safeParse(value).success && isNumeric(value))
  .transform((value) => MathBN.convert(String(value)));

export const BigNumberInstance = z.custom<IBigNumber>((value) => value instanceof BigNumber);

const MarkedAsBigNumber = z.object({ bigNumber: z.union([BigNumberJSInstance, BigNumberJSOfAnotherCopy]) });

const BigNumberOfAnotherCopy = z
  .custom<unknown>((value) => MarkedAsBigNumber.safeParse(value).success && isNumeric(value))
  .transform((value): unknown => new BigNumber({ value: String(value) }))
  .pipe(BigNumberInstance);

export const QueriedMoney: z.ZodType<BigNumberInput> = z.union([
  z.number(),
  z.string().refine(isNumeric),
  BigNumberInstance,
  BigNumberOfAnotherCopy,
  BigNumberJSInstance,
  BigNumberJSOfAnotherCopy,
  z.looseObject({ value: z.union([z.string(), z.number()]) }),
]);

type EnumColumnValue = string;

export type QueriedRow<T> = {
  [K in keyof T]: T[K] extends string ? EnumColumnValue : T[K] extends BigNumberValue ? BigNumberInput : T[K];
};

export type Nullish<T> = { [K in keyof T]?: T[K] | null | undefined };

export type Related<T, Row> = { [K in keyof T]: NonNullable<T[K]> extends readonly unknown[] ? Row[] : Row };
