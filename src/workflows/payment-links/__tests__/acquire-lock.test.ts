import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

import { isLockHeld } from '../../paypal-reconciliation/_testing';
import { containerOf } from '../_testing';
import { acquirePaymentLinkLockStep, releasePaymentLinkLockStep } from '../steps/acquire-lock';
import { loggedLocking } from './logged-locking';

const KEY = 'paypal:payment-collection:paycol_1';

const workflow = createWorkflow('workflow', (input: { payment_collection_id: string; timeout: number }) => {
  releasePaymentLinkLockStep(acquirePaymentLinkLockStep(input));
  return new WorkflowResponse(input);
});

const containerWith = (locking: object, cart?: { id: string }) =>
  containerOf({
    [Modules.LOCKING]: locking,
    [ContainerRegistrationKeys.QUERY]: { graph: () => Promise.resolve({ data: [{ cart }] }) },
    [ContainerRegistrationKeys.LOGGER]: { warn: () => undefined },
  });

const run = (locking: object, timeout = 0, cart?: { id: string }) =>
  workflow(containerWith(locking, cart)).run({ input: { payment_collection_id: 'paycol_1', timeout } });

describe('the lock steps of a payment link', () => {
  it('acquire and release the own key of the collection with the transaction of the workflow as owner, and the ttl of the completion lock', async () => {
    const { real, locking, calls } = loggedLocking();

    await run(locking);

    const [acquire, release] = calls;
    expect({
      calls: calls.map(({ call, key }) => `${call} ${key}`),
      ttl: acquire?.expire,
      same: acquire?.ownerId === release?.ownerId,
      heldAfter: await isLockHeld(real, KEY),
    }).toEqual({
      calls: ['acquire paypal:payment-collection:paycol_1', 'release paypal:payment-collection:paycol_1'],
      ttl: 120,
      same: true,
      heldAfter: false,
    });
    expect(acquire?.ownerId).toEqual(expect.any(String));
  });

  it('take the cart id of a collection with cart, the key of the completion lock', async () => {
    const { real, locking, calls } = loggedLocking();

    await run(locking, 0, { id: 'cart_1' });

    expect(calls.map(({ call, key }) => `${call} ${key}`)).toEqual(['acquire cart_1', 'release cart_1']);
    expect(await isLockHeld(real, 'cart_1')).toBe(false);
  });

  it('exclude each other: of two runs at once one answers payment_link_busy', async () => {
    const { real, locking } = loggedLocking();
    const holdStep = createStep('hold', async (_lock: { key: string }) => {
      await new Promise((resume) => setTimeout(resume, 50));
      return new StepResponse();
    });
    const holding = createWorkflow('holding', (input: { payment_collection_id: string; timeout: number }) => {
      const lock = acquirePaymentLinkLockStep(input);
      holdStep(lock);
      releasePaymentLinkLockStep(lock);
      return new WorkflowResponse(input);
    });
    const runHolding = () =>
      holding(containerWith(locking)).run({ input: { payment_collection_id: 'paycol_1', timeout: 0 } });

    const results = await Promise.allSettled([runHolding(), runHolding()]);

    expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { type: 'conflict', code: 'payment_link_busy' },
    });
    expect(await isLockHeld(real, KEY)).toBe(false);
  });

  it('answers payment_link_busy when the lock stays taken, whatever text the provider throws', async () => {
    // @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:66
    const taken = new Error('"paycol_1" is already locked.');

    await expect(run({ ...loggedLocking().real, acquire: () => Promise.reject(taken) })).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_busy',
      cause: taken,
    });
  });

  it('retries until the lock is free within the timeout', async () => {
    const { real, locking, calls } = loggedLocking();
    await real.acquire(KEY, { ownerId: 'someone else' });
    const acquires = () => calls.filter(({ call }) => call === 'acquire').length;
    const freedAfterTwoRefusals: typeof locking = {
      ...locking,
      release: async (key, args) => {
        if (acquires() === 2) await real.release(KEY, { ownerId: 'someone else' });
        return locking.release(key, args);
      },
    };

    await run(freedAfterTwoRefusals, 5);

    expect(acquires()).toBe(3);
  });

  it('does not fail the workflow when the release fails, a payment that PayPal holds must not be canceled for it', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = {
      ...loggedLocking().real,
      release: () => Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'down')),
    };
    const container = containerOf({
      [Modules.LOCKING]: locking,
      [ContainerRegistrationKeys.QUERY]: { graph: () => Promise.resolve({ data: [] }) },
      [ContainerRegistrationKeys.LOGGER]: { warn },
    });

    await expect(
      workflow(container).run({ input: { payment_collection_id: 'paycol_1', timeout: 0 } }),
    ).resolves.toBeDefined();

    expect(warn.mock.calls[0]?.[0]).toContain('not released');
  });
});

describe('the lock steps of a payment link, failure paths', () => {
  const failingStep = createStep('failing', (_lock: { key: string }) =>
    Promise.reject(new MedusaError(MedusaError.Types.NOT_ALLOWED, 'later step failed')),
  );
  const failingAfterAcquire = createWorkflow(
    'failing-after-acquire',
    (input: { payment_collection_id: string; timeout: number }) => {
      const lock = acquirePaymentLinkLockStep(input);
      return new WorkflowResponse(failingStep(lock));
    },
  );

  it('releases the key with the owner of the acquire when a later step fails', async () => {
    const { real, locking, calls } = loggedLocking();
    const container = containerWith(locking);

    await expect(
      failingAfterAcquire(container).run({ input: { payment_collection_id: 'paycol_1', timeout: 0 } }),
    ).rejects.toMatchObject({ message: 'later step failed' });

    const [acquire, release] = calls;
    expect(calls.map(({ call, key }) => `${call} ${key}`)).toEqual([
      'acquire paypal:payment-collection:paycol_1',
      'release paypal:payment-collection:paycol_1',
    ]);
    expect(release?.ownerId).toBe(acquire?.ownerId);
    expect(await isLockHeld(real, KEY)).toBe(false);
  });
});

describe('the lock steps of a payment link, a refused acquire', () => {
  it('compensates without anything to release and ends the transaction as reverted', async () => {
    const { real, locking, calls } = loggedLocking();
    await real.acquire(KEY, { ownerId: 'someone else' });
    const container = containerWith(locking);

    const { errors, transaction } = await workflow(container).run({
      input: { payment_collection_id: 'paycol_1', timeout: 0 },
      throwOnError: false,
    });

    expect({
      errors: errors.map(({ error }: { error: unknown }) => (MedusaError.isMedusaError(error) ? error.type : error)),
      state: transaction.getFlow().state,
      calls: calls.map(({ call }) => call),
      stillHeld: await isLockHeld(real, KEY),
    }).toEqual({ errors: ['conflict'], state: 'reverted', calls: ['acquire', 'release'], stillHeld: true });
  });
});

describe('the lock steps of a payment link, an empty transaction id', () => {
  it('refuses before it takes the lock: Medusa replaces only a missing id, and an empty one must not own the key', async () => {
    const { real, locking, calls } = loggedLocking();
    const container = containerWith(locking);

    await expect(
      workflow(container).run({
        input: { payment_collection_id: 'paycol_1', timeout: 0 },
        context: { transactionId: '' },
      }),
    ).rejects.toMatchObject({ type: 'unexpected_state', message: 'A step of a workflow has a transaction id' });

    expect(calls).toEqual([]);
    expect(await isLockHeld(real, KEY)).toBe(false);
  });
});
