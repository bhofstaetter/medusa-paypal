import { asFunction } from '@medusajs/framework/awilix';
import { createMedusaContainer } from '@medusajs/framework/utils';

export function containerOf(registrations: Record<string, unknown>) {
  const container = createMedusaContainer();
  for (const key of Object.keys(registrations))
    container.register(
      key,
      asFunction(() => registrations[key]),
    );
  return container;
}

type Value = string | number | boolean | null | Row | Row[];
export type Row = { [field: string]: Value };

const projectedValue = (value: Value, fields: string[]): Value => {
  if (fields.length === 0 || typeof value !== 'object' || value === null) {
    return value;
  }
  return Array.isArray(value) ? value.map((item) => projectedRow(item, fields)) : projectedRow(value, fields);
};

export function projectedRow(row: Row, fields: string[]): Row {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([name]) => fields.some((field) => field === name || field === '*' || field.startsWith(`${name}.`)))
      .map(([name, value]) => [
        name,
        projectedValue(
          value,
          fields.filter((field) => field.startsWith(`${name}.`)).map((field) => field.slice(name.length + 1)),
        ),
      ]),
  );
}
