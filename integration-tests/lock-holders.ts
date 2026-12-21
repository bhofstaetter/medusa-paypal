import type { ILockingModule, MedusaContainer } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';

import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';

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

function deferred() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

// A real payment link workflow step holds the lock of the collection until the returned function releases it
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
