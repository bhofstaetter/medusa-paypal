import { container } from '@medusajs/framework';
import type { ILockingModule, IWorkflowEngineService } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import startCommand from '@medusajs/medusa/commands/start';
import { register } from 'ts-node';

import { postgresProviderOf } from '../.medusa/server/src/workflows/paypal-checkout/lib/postgres-lock.js';

const PAYPAL = 'https://api-m.sandbox.paypal.com';
// More than the 10 connections of the pool: a connection that still waits for a lock holds up one of them
const PARALLEL_READS = 20;

const { fetch: fetchFromNetwork } = globalThis;
globalThis.fetch = (input, init) =>
  typeof input === 'string' && input.startsWith(PAYPAL)
    ? fetchFromNetwork(`${process.env['PAYPAL_STAND_IN']}/${input}`, init)
    : fetchFromNetwork(input, init);

const commands = {
  reconcile: async () => {
    await container
      .resolve<IWorkflowEngineService>(Modules.WORKFLOW_ENGINE)
      .run('job-reconcile-paypal-payments', { throwOnError: true });
  },
  read: async () => {
    const query = container.resolve(ContainerRegistrationKeys.QUERY);
    await Promise.all(
      Array.from({ length: PARALLEL_READS }, () => query.graph({ entity: 'payment', fields: ['id', 'refunds.id'] })),
    );
  },
};
const request = z.object({ id: z.number(), command: z.enum(['reconcile', 'read']) });
export type Command = z.infer<typeof request>['command'];

const tell = (message: object) => process.send?.(message);

function tellKeysOf(owner: object, name: string) {
  const method: unknown = Reflect.get(owner, name);
  if (typeof method !== 'function') {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `Medusa's locking has no ${name}`);
  }
  Object.assign(owner, {
    [name]: (...args: unknown[]): unknown => {
      tell({ lockRequested: [args[0]].flat() });
      return Reflect.apply(method, owner, args);
    },
  });
}

function tellRequestedLocks(locking: ILockingModule) {
  tellKeysOf(locking, 'acquire');
  tellKeysOf(locking, 'execute');
  const postgres = postgresProviderOf(locking);
  if (postgres) {
    tellKeysOf(postgres, 'hashStringToInt');
  }
}

process.on('disconnect', () => process.exit());
process.on('message', (message) => {
  const { id, command } = request.parse(message);
  commands[command]().then(
    () => tell({ id }),
    (error: unknown) => tell({ id, error: String(error) }),
  );
});

register();
await startCommand.default({ directory: process.cwd(), port: Number(process.env['PORT']) });
tellRequestedLocks(container.resolve(Modules.LOCKING));
tell({ ready: true });
