import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';

import { containerOf, projectedRow } from '../../workflows/payment-links/_testing';
import type { Row } from '../../workflows/payment-links/_testing';
import { configRegistrationOf, providerEntryOf } from '../../workflows/paypal-checkout/_testing';
import { eventBusOf, inMemoryLocking } from '../../workflows/paypal-reconciliation/_testing';
import type { Event } from '../../workflows/paypal-reconciliation/_testing';
import middlewares from '../middlewares';

type Rows = Record<string, Row[]>;
type GraphQuery = { entity: string; fields: string[]; filters: Record<string, unknown> };

const medusaQueryOf = (rows: Rows) => ({
  // like Medusa, a filter without a value matches every row
  graph: ({ entity, fields, filters }: GraphQuery) =>
    Promise.resolve({
      data: (rows[entity] ?? [])
        .filter((row) => Object.entries(filters).every(([field, value]) => value === undefined || row[field] === value))
        .map((row) => projectedRow(row, fields)),
    }),
});

export function shopOf(rows: Rows, payment: object = {}) {
  const lockedKeys: (string | string[])[] = [];
  const events: Event[] = [];
  const locking = inMemoryLocking();
  const container = containerOf({
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: medusaQueryOf(rows),
    [ContainerRegistrationKeys.LOGGER]: { info: () => {}, warn: () => {}, error: () => {} },
    [Modules.PAYMENT]: payment,
    [Modules.EVENT_BUS]: eventBusOf(events, undefined),
    [Modules.LOCKING]: {
      ...locking,
      acquire: (...[keys, args]: Parameters<typeof locking.acquire>) => {
        lockedKeys.push(keys);
        return locking.acquire(keys, args);
      },
    },
  });
  return { container, lockedKeys, events };
}

const pathPatternOf = (matcher: string) =>
  new RegExp(`^${matcher.replaceAll('*', '.*').replaceAll(/:(\w+)/g, '(?<$1>[^/]+)')}$`);

function guardsOf(method: string, path: string) {
  const matching = (middlewares.routes ?? []).flatMap((route) => {
    const match = pathPatternOf(String(route.matcher)).exec(path);
    const methods: string[] | undefined = route.methods;
    return match && (methods === undefined || methods.includes(method)) ? [{ route, params: match.groups }] : [];
  });
  return {
    params: Object.fromEntries(matching.flatMap(({ params }) => Object.entries(params ?? {}))),
    handlers: matching.flatMap(({ route }) => route.middlewares ?? []),
  };
}

export async function sendThroughGuards(
  request: `${'GET' | 'POST' | 'DELETE'} /${string}`,
  {
    container,
    body = {},
    answer = {},
    stored,
  }: { container: MedusaContainer; body?: unknown; answer?: unknown; stored?: unknown },
) {
  const [method = '', path = ''] = request.split(' ');
  const { params, handlers } = guardsOf(method, path);
  const sent: unknown[] = [];
  const atRoute: { body?: unknown; validatedBody?: unknown; stored?: unknown } = {};
  const req = { params, body, validatedBody: body, scope: container };
  const res = {
    statusCode: 200,
    json: (answered: unknown) => {
      sent.push(answered);
      return res.end();
    },
    end: () => res,
  };
  const passOn = async (index: number): Promise<void> => {
    const handler = handlers[index];
    if (!handler) {
      Object.assign(atRoute, structuredClone({ body: req.body, validatedBody: req.validatedBody, stored }));
      res.json(answer);
      return;
    }
    let passed: Promise<void> | undefined;
    const next = () => {
      passed = passOn(index + 1).finally(() => res.end());
      passed.catch(() => undefined);
    };
    try {
      await Reflect.apply(handler, undefined, [req, res, next]);
    } catch (error) {
      throw passed
        ? Object.assign(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'A guard failed after next()'), {
            cause: error,
          })
        : error;
    }
    if (!passed && sent.length === 0)
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'The request got no answer');
    await passed;
  };
  await passOn(0);
  return { sent, atRoute };
}
