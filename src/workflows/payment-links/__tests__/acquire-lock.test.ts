import { asValue } from '@medusajs/framework/awilix';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

import { acquirePaymentLinkLockStep, releasePaymentLinkLockStep } from '../steps/acquire-lock';

const workflow = createWorkflow('workflow', (input: { payment_collection_id: string; timeout: number }) => {
  releasePaymentLinkLockStep(acquirePaymentLinkLockStep(input));
  return new WorkflowResponse(input);
});

const run = (locking: object, timeout = 0, cart?: { id: string }) => {
  const container = createMedusaContainer();
  container.register(Modules.LOCKING, asValue(locking));
  container.register(ContainerRegistrationKeys.QUERY, asValue({ graph: () => Promise.resolve({ data: [{ cart }] }) }));
  container.register(ContainerRegistrationKeys.LOGGER, asValue({ warn: () => undefined }));
  return workflow(container).run({ input: { payment_collection_id: 'paycol_1', timeout } });
};

type Args = { ownerId?: string; expire?: number };

// The owner rule of acquire in the Postgres locking provider (advisory-lock.js:70-78): a taken key is refused to every other
// owner. It does not model the expiry, which that provider ignores for other owners: integration-tests/payment-link.test.ts
// runs the steps against the real provider
function ownedLocking() {
  const owners = new Map<string, string | undefined>();
  const calls: { call: string; key: string; ownerId: string | undefined; expire?: number | undefined }[] = [];
  return {
    calls,
    acquire: (key: string, args?: Args) => {
      calls.push({ call: 'acquire', key, ownerId: args?.ownerId, expire: args?.expire });
      if (owners.has(key) && owners.get(key) !== args?.ownerId) {
        // @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:75
        return Promise.reject(new MedusaError(MedusaError.Types.CONFLICT, `Failed to acquire lock for key "${key}"`));
      }
      owners.set(key, args?.ownerId);
      return Promise.resolve();
    },
    release: (key: string, args?: Args) => {
      calls.push({ call: 'release', key, ownerId: args?.ownerId });
      if (owners.get(key) !== args?.ownerId) return Promise.resolve(false);
      owners.delete(key);
      return Promise.resolve(true);
    },
  };
}

describe('the lock steps of a payment link', () => {
  it('acquire and release the own key of the collection with the transaction of the workflow as owner, and the ttl of the completion lock', async () => {
    const locking = ownedLocking();

    await run(locking);

    const [acquire, release] = locking.calls;
    expect({
      calls: locking.calls.map(({ call, key }) => `${call} ${key}`),
      ttl: acquire?.expire,
      same: acquire?.ownerId === release?.ownerId,
    }).toEqual({
      calls: ['acquire paypal:payment-collection:paycol_1', 'release paypal:payment-collection:paycol_1'],
      ttl: 120,
      same: true,
    });
    expect(acquire?.ownerId).toEqual(expect.any(String));
  });

  it('take the cart id of a collection with cart, the key of the completion lock', async () => {
    const locking = ownedLocking();

    await run(locking, 0, { id: 'cart_1' });

    expect(locking.calls.map(({ call, key }) => `${call} ${key}`)).toEqual(['acquire cart_1', 'release cart_1']);
  });

  it('exclude each other: of two runs at once one answers payment_link_busy', async () => {
    const locking = ownedLocking();
    const slow = {
      ...locking,
      release: async (key: string, args?: Args) => (
        await new Promise((r) => setTimeout(r, 50)),
        locking.release(key, args)
      ),
    };

    const results = await Promise.allSettled([run(slow), run(slow)]);

    expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { type: 'conflict', code: 'payment_link_busy' },
    });
  });

  it('answers payment_link_busy when the lock stays taken, whatever text the provider throws', async () => {
    // @medusajs/locking-postgres 2.24.1 and 2.25.0, dist/services/advisory-lock.js:66
    const taken = new Error('"paycol_1" is already locked.');

    await expect(
      run({ acquire: () => Promise.reject(taken), release: () => Promise.resolve(true) }),
    ).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_busy',
      cause: taken,
    });
  });

  it('retries until the lock is free within the timeout', async () => {
    let refusals = 2;
    const acquire = vi.fn<() => Promise<void>>(() => {
      if (refusals-- > 0) return Promise.reject(new MedusaError(MedusaError.Types.CONFLICT, 'taken'));
      return Promise.resolve();
    });

    await run({ acquire, release: () => Promise.resolve(true) }, 5);

    expect(acquire.mock.calls.length).toBe(3);
  });

  it('does not fail the workflow when the release fails, a payment that PayPal holds must not be canceled for it', async () => {
    const warn = vi.fn<(message: string) => void>();
    const locking = {
      ...ownedLocking(),
      release: () => Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'down')),
    };
    const container = createMedusaContainer();
    container.register(Modules.LOCKING, asValue(locking));
    container.register(ContainerRegistrationKeys.QUERY, asValue({ graph: () => Promise.resolve({ data: [] }) }));
    container.register(ContainerRegistrationKeys.LOGGER, asValue({ warn }));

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
    const locking = ownedLocking();
    const container = createMedusaContainer();
    container.register(Modules.LOCKING, asValue(locking));
    container.register(ContainerRegistrationKeys.QUERY, asValue({ graph: () => Promise.resolve({ data: [{}] }) }));
    container.register(ContainerRegistrationKeys.LOGGER, asValue({ warn: () => undefined }));

    await expect(
      failingAfterAcquire(container).run({ input: { payment_collection_id: 'paycol_1', timeout: 0 } }),
    ).rejects.toMatchObject({ message: 'later step failed' });

    const [acquire, release] = locking.calls;
    expect(locking.calls.map(({ call, key }) => `${call} ${key}`)).toEqual([
      'acquire paypal:payment-collection:paycol_1',
      'release paypal:payment-collection:paycol_1',
    ]);
    expect(release?.ownerId).toBe(acquire?.ownerId);
  });
});

describe('the lock steps of a payment link, a refused acquire', () => {
  it('compensates without anything to release and ends the transaction as reverted', async () => {
    const locking = ownedLocking();
    await locking.acquire('paypal:payment-collection:paycol_1', { ownerId: 'someone else' });
    locking.calls.length = 0;
    const container = createMedusaContainer();
    container.register(Modules.LOCKING, asValue(locking));
    container.register(ContainerRegistrationKeys.QUERY, asValue({ graph: () => Promise.resolve({ data: [{}] }) }));
    container.register(ContainerRegistrationKeys.LOGGER, asValue({ warn: () => undefined }));

    const { errors, transaction } = await workflow(container).run({
      input: { payment_collection_id: 'paycol_1', timeout: 0 },
      throwOnError: false,
    });

    expect({
      errors: errors.map((error) => error.error.type),
      state: transaction.getFlow().state,
      // the release is the give-back of acquireLocked: the compensation has nothing to release
      calls: locking.calls.map(({ call }) => call),
    }).toEqual({ errors: ['conflict'], state: 'reverted', calls: ['acquire', 'release'] });
  });
});

describe('the lock steps of a payment link, an empty transaction id', () => {
  // workflow-export.js 2.24.1:106 fills in a transaction id only for a missing one (??=): run({ context: { transactionId: '' } })
  // hands '' to every step, and '' must not become the owner of the key
  it('refuses before it takes the lock', async () => {
    const locking = ownedLocking();
    const container = createMedusaContainer();
    container.register(Modules.LOCKING, asValue(locking));
    container.register(ContainerRegistrationKeys.QUERY, asValue({ graph: () => Promise.resolve({ data: [{}] }) }));
    container.register(ContainerRegistrationKeys.LOGGER, asValue({ warn: () => undefined }));

    await expect(
      workflow(container).run({
        input: { payment_collection_id: 'paycol_1', timeout: 0 },
        context: { transactionId: '' },
      }),
    ).rejects.toMatchObject({ type: 'unexpected_state', message: 'A step of a workflow has a transaction id' });

    expect(locking.calls).toEqual([]);
  });
});
