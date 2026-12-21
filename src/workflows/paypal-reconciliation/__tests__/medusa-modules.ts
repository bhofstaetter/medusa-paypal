import { asValue } from '@medusajs/framework/awilix';
import { logger as medusaLogger } from '@medusajs/framework/logger';
import { MedusaModule } from '@medusajs/framework/modules-sdk';
import type { EventBusTypes, IEventBusModuleService, ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { service as LocalEventBusService } from '@medusajs/medusa/event-bus-local';
import { vi } from 'vitest';

type Locking = Pick<ILockingModule, 'execute' | 'acquire' | 'release'>;
let unsharedLockingModules = 0;

export function inMemoryLocking(): Locking {
  const sharedContainer = createMedusaContainer();
  sharedContainer.register(ContainerRegistrationKeys.LOGGER, asValue({ info: () => undefined }));
  const loaded = MedusaModule.bootstrap<ILockingModule>({
    moduleKey: Modules.LOCKING,
    defaultPath: '@medusajs/medusa/locking',
    sharedContainer,
    declaration: { scope: 'internal', options: { unsharedInstance: ++unsharedLockingModules } },
  }).then(
    ({ [Modules.LOCKING]: locking }) =>
      locking ?? Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'the locking module did not load')),
  );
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
export const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const rowAt = (row: Row | undefined, field: string) => {
  const value = row?.[field];
  return isRow(value) ? value : undefined;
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
  if (emitFailure !== undefined) {
    return { emit: vi.fn<() => Promise<void>>().mockRejectedValue(emitFailure) };
  }
  const eventBus = new LocalEventBusService(
    Object.assign(createMedusaContainer(), { logger: medusaLogger }),
    {},
    { scope: 'internal' },
  );
  eventBus.subscribe('*', ({ name, data }) => Promise.resolve(void events.push({ name, data })));
  return eventBus;
}
