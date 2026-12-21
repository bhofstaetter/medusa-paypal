import { asValue } from '@medusajs/framework/awilix';
import { logger as medusaLogger } from '@medusajs/framework/logger';
import { MedusaModule } from '@medusajs/framework/modules-sdk';
import type {
  EventBusTypes,
  ICachingModuleService,
  IEventBusModuleService,
  ILockingModule,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { service as LocalEventBusService } from '@medusajs/medusa/event-bus-local';
import { vi } from 'vitest';

import { isRecord } from '../../../shared/record';

type Locking = Pick<ILockingModule, 'execute' | 'acquire' | 'release'>;
let unsharedModules = 0;

async function unsharedModuleOf<T>(moduleKey: string, defaultPath: string): Promise<T> {
  const sharedContainer = createMedusaContainer();
  sharedContainer.register(ContainerRegistrationKeys.LOGGER, asValue({ info: () => undefined }));
  const { [moduleKey]: loaded } = await MedusaModule.bootstrap<T>({
    moduleKey,
    defaultPath,
    sharedContainer,
    declaration: { scope: 'internal', options: { unsharedInstance: ++unsharedModules } },
  });
  return loaded ?? Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `${moduleKey} did not load`));
}

export const inMemoryCaching = () =>
  unsharedModuleOf<ICachingModuleService>(Modules.CACHING, '@medusajs/medusa/caching');

export function inMemoryLocking(): Locking {
  const loaded = unsharedModuleOf<ILockingModule>(Modules.LOCKING, '@medusajs/medusa/locking');
  return {
    execute: async (keys, job, args) => (await loaded).execute(keys, job, args),
    acquire: async (keys, args) => (await loaded).acquire(keys, args),
    release: async (keys, args) => (await loaded).release(keys, args),
  };
}
export const isLockHeld = (locking: Locking, key: string) =>
  locking.acquire(key).then(
    async () => !(await locking.release(key)),
    () => true,
  );
let probesInTurn = Promise.resolve();
export function heldLocksOf(locking: Locking, keys: string[]): Promise<string[]> {
  const probed = probesInTurn.then(async () => {
    const held = await Promise.all(keys.map(async (key) => isLockHeld(locking, key)));
    return keys.filter((_key, index) => held[index]);
  });
  probesInTurn = probed.then(
    () => undefined,
    () => undefined,
  );
  return probed;
}

export type Row = Record<string, unknown>;
export const rowAt = (row: Row | undefined, field: string) => {
  const value = row?.[field];
  return isRecord(value) ? value : undefined;
};

export const lockKeysOf = (rows: Row[]) => [
  ...new Set([
    'paypal-reconciliation',
    'cart_1',
    ...rows.flatMap((row) => {
      const payment = rowAt(row, 'payment');
      return [
        `paypal-reconciliation:${String(row['id'])}`,
        `paypal:payment-collection:${String(rowAt(row, 'payment_collection')?.['id'])}`,
        ...(payment ? [`payment-refund:${String(payment['id'])}`] : []),
      ];
    }),
  ]),
];

export type Event = Pick<EventBusTypes.Event, 'name' | 'data'>;

export function eventBusOf(events: Event[], emitFailure: unknown): Pick<IEventBusModuleService, 'emit'> {
  const eventBus = new LocalEventBusService(
    Object.assign(createMedusaContainer(), { logger: medusaLogger }),
    {},
    { scope: 'internal' },
  );
  eventBus.subscribe('*', ({ name, data }) => Promise.resolve(void events.push({ name, data })));
  return emitFailure === undefined
    ? eventBus
    : Object.assign(eventBus, { emit: vi.fn<() => Promise<void>>().mockRejectedValue(emitFailure) });
}
