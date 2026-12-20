import { asValue } from '@medusajs/framework/awilix';
import { MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

import { acquirePaymentLinkLockStep } from '../steps/acquire-lock';

const workflow = createWorkflow(
  'workflow',
  (input: { key: string; timeout: number; ttl: number }) => new WorkflowResponse(acquirePaymentLinkLockStep(input)),
);

const run = (locking: object, timeout = 0) => {
  const container = createMedusaContainer();
  container.register(Modules.LOCKING, asValue(locking));
  return workflow(container).run({ input: { key: 'paycol_1', timeout, ttl: 120 } });
};

// @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:66
const alreadyLockedByPostgres = () => Promise.reject(new Error('"paycol_1" is already locked.'));

describe('acquirePaymentLinkLockStep', () => {
  it('takes the lock with the ttl', async () => {
    const acquire = vi.fn<(key: string, args: object) => Promise<void>>(async () => {});

    await run({ acquire });

    expect(acquire.mock.calls).toEqual([['paycol_1', { expire: 120 }]]);
  });

  it('answers payment_link_busy when the lock stays taken, whatever text the provider throws', async () => {
    await expect(run({ acquire: alreadyLockedByPostgres })).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_busy',
    });
  });

  it('retries until the lock is free within the timeout', async () => {
    let refusals = 2;
    const acquire = vi.fn<() => Promise<void>>(async () => {
      if (refusals-- > 0) throw new MedusaError(MedusaError.Types.CONFLICT, 'taken');
    });

    await run({ acquire }, 5);

    expect(acquire.mock.calls.length).toBe(3);
  });
});
