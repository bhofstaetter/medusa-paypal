import { setTimeout as sleep } from 'node:timers/promises';

import type { ILockingModule, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';
import { vi } from 'vitest';

import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';
import { postgresProviderOf } from '../.medusa/server/src/workflows/paypal-checkout/lib/postgres-lock';

const linkLockHolders = new Map<string, { entered: () => void; gate: Promise<void> }>();
const holdUntilReleasedStep = createStep('hold-until-released', async (input: { payment_collection_id: string }) => {
  const holder = linkLockHolders.get(input.payment_collection_id);
  holder?.entered();
  await holder?.gate;
  return new StepResponse(undefined);
});
const holdPaymentLinkLockWorkflow = createWorkflow(
  'hold-payment-link-lock',
  (input: { payment_collection_id: string; timeout: number }) => {
    const lock = acquirePaymentLinkLockStep(input);
    holdUntilReleasedStep(input);
    releasePaymentLinkLockStep(lock);
    return new WorkflowResponse(input);
  },
);

export function deferred<T = void>() {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve: (value: T) => resolve?.(value) };
}

export async function holdPaymentLinkLock(container: MedusaContainer, paymentCollectionId: string) {
  const entered = deferred();
  const gate = deferred();
  linkLockHolders.set(paymentCollectionId, { entered: entered.resolve, gate: gate.promise });
  const run = holdPaymentLinkLockWorkflow(container).run({
    input: { payment_collection_id: paymentCollectionId, timeout: 0 },
  });
  await Promise.race([entered.promise, run]);
  return async () => {
    gate.resolve();
    await run;
  };
}

export async function holdRefundLock(container: MedusaContainer, paymentId: string) {
  const entered = deferred();
  const gate = deferred();
  const run = container
    .resolve<ILockingModule>(Modules.LOCKING)
    .execute(`payment-refund:${paymentId}`, () => (entered.resolve(), gate.promise), { timeout: 5 });
  await Promise.race([entered.promise, run]);
  return async () => {
    gate.resolve();
    await run;
  };
}

// The plugin takes the lock of Medusa's Postgres provider itself (postgres-lock.ts); it hashes the key once per request
export function spyOnLockRequests(container: MedusaContainer) {
  const locking = container.resolve<ILockingModule>(Modules.LOCKING);
  const postgres = postgresProviderOf(locking);
  return postgres ? vi.spyOn(postgres, 'hashStringToInt') : vi.spyOn(locking, 'execute');
}

const advisoryLockIds = z.object({ rows: z.array(z.object({ id: z.string() })) });

export async function advisoryLocksOf(container: MedusaContainer) {
  const result: unknown = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `SELECT classid || ':' || objid AS id FROM pg_locks
      WHERE locktype = 'advisory' AND granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  return advisoryLockIds.parse(result).rows.map(({ id }) => id);
}

export function advisoryLocksByKeyOf(container: MedusaContainer, keys: string[]) {
  const locking = container.resolve<ILockingModule>(Modules.LOCKING);
  return keys.reduce(
    async (earlierKeys, key) =>
      new Map(await earlierKeys).set(key, await locking.execute(key, () => advisoryLocksOf(container))),
    Promise.resolve(new Map<string, string[]>()),
  );
}

export async function endsWithin(container: MedusaContainer, run: Promise<unknown>, seconds: number) {
  const ended = run.then(() => true);
  if (await Promise.race([ended, sleep(seconds * 1000, false)])) {
    return true;
  }
  await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
  );
  await ended.catch(() => undefined);
  return false;
}
