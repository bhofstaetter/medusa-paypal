import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

export function fieldOf(value: unknown, key: PropertyKey): unknown {
  return value === null || value === undefined ? undefined : Reflect.get(new Object(value), key);
}

export function readable<S extends z.ZodRawShape>({ shape }: z.ZodObject<S>) {
  return z.custom<z.output<z.ZodObject<S>>>(
    (value) =>
      value !== null &&
      value !== undefined &&
      Object.entries(shape).every(([key, field]) => z.safeParse(field, fieldOf(value, key)).success),
  );
}

type Item<T> = T | null | undefined;
export type Listed<T> = Item<T>[] | { 0?: Item<T>; length: unknown } | null | undefined;

export const listed = <T extends z.ZodType>(item: T) =>
  z.union([z.array(item.nullish()), readable(z.object({ 0: item.nullish(), length: z.unknown() }))]).nullish();

const unreadable = () =>
  new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'PayPal answered in a form the plugin cannot read');

const isList = <T>(list: Listed<T>): list is Item<T>[] => Array.isArray(list);

export function listOf<T>(list: Listed<T>): Item<T>[] {
  if (list === null || list === undefined) {
    return [];
  }
  if (!isList(list)) {
    throw unreadable();
  }
  return list;
}

export function present<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) {
    throw unreadable();
  }
  return value;
}

export function optionalText(value: unknown, refusal = unreadable): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw refusal();
  }
  return value;
}

export function primitiveOf(value: unknown): number | string {
  const text = String(value);
  return value === null || typeof value === 'number' || typeof value === 'boolean' ? Number(value) : text;
}
