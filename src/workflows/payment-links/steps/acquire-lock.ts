import { setTimeout as sleep } from 'node:timers/promises';

import { Modules } from '@medusajs/framework/utils';
import { StepResponse, createStep } from '@medusajs/framework/workflows-sdk';

import { paymentLinkBusy } from '../lib/conflict';

const RETRY_INTERVAL_MS = 300;

// Like Medusa's acquireLockStep, but a lock that stays taken ends as paymentLinkBusy whatever text the provider throws
export const acquirePaymentLinkLockStep = createStep(
  'acquire-payment-link-lock',
  async (input: { key: string; timeout: number; ttl: number }, { container }) => {
    const locking = container.resolve(Modules.LOCKING);
    const giveUpAt = Date.now() + input.timeout * 1000;
    for (;;) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
        await locking.acquire(input.key, { expire: input.ttl });
        return new StepResponse(undefined, input.key);
      } catch {
        if (Date.now() >= giveUpAt) {
          throw paymentLinkBusy();
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other until the timeout
      await sleep(RETRY_INTERVAL_MS);
    }
  },
  async (key, { container }) => {
    if (key) {
      await container.resolve(Modules.LOCKING).release(key);
    }
  },
);
