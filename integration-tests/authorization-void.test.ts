import type { IEventBusModuleService, ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorizationOf, outcomesOf, stringMatching } from '../src/providers/paypal/_testing';
import {
  ANY_DATE,
  ONE_VOID,
  authorizeAtPayPal,
  authorizedPayment,
  cartlessSession,
  hoursAgo,
  linkOrder,
  paymentOfCanceledOrder,
  reconcile,
  reportsDuring,
  storedPayments,
  voidRequestsOf,
} from './authorization-void-rows';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loggedFromNow,
  paymentOfCart,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
} from './helpers';
import { apiOf, completionBody } from './http';
import { advisoryLocksByKeyOf, advisoryLocksOf, endsWithin } from './lock-holders';
import { runReconciliationJob } from './reconciliation-job.mts';

process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

const OUTSIDE_HOURLY_WINDOWS_HOURS = 100 * 24 + 5;
const PROBE = 'lock-probe';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);

    async function reconcileWith(
      autoVoid: string | undefined,
      { paypal, paymentId }: { paypal: ReturnType<typeof fakePayPal>; paymentId: string },
    ) {
      vi.stubEnv('PAYPAL_RECONCILIATION_AUTO_VOID', autoVoid);
      const { kinds } = await reconcile(getContainer());
      const stored = await storedPayments(getContainer(), paymentId);
      return { canceled: stored.map(({ canceled_at }) => canceled_at), voids: voidRequestsOf(paypal), kinds };
    }

    describe('PAYPAL_RECONCILIATION_AUTO_VOID', () => {
      it.each([undefined, '', 'true'])('voids an orphaned authorization as before when it is "%s"', async (value) => {
        expect(await reconcileWith(value, await authorizedPayment(getContainer()))).toEqual({
          canceled: [ANY_DATE],
          voids: ONE_VOID,
          kinds: ['authorization-without-order'],
        });
      });

      it('voids the authorization of a canceled order as before when it is unset', async () => {
        expect(await reconcileWith(undefined, await paymentOfCanceledOrder(getContainer()))).toEqual({
          canceled: [ANY_DATE],
          voids: ONE_VOID,
          kinds: [],
        });
      });

      it('only reports an orphaned authorization when it is false', async () => {
        expect(await reconcileWith('false', await authorizedPayment(getContainer()))).toEqual({
          canceled: [null],
          voids: [],
          kinds: ['authorization-void-disabled'],
        });
      });

      it('only reports the open authorization of a canceled order when it is false', async () => {
        expect(await reconcileWith('false', await paymentOfCanceledOrder(getContainer()))).toEqual({
          canceled: [null],
          voids: [],
          kinds: ['canceled-order-authorization-open'],
        });
      });
    });

    it('voids an orphaned authorization through the Medusa payment and logs it', async () => {
      const { paypal, paymentId } = await authorizedPayment(getContainer());
      const callsBefore = paypal.calls.length;

      const { logs } = await reconcile(getContainer());

      const [payment] = await storedPayments(getContainer(), paymentId);
      expect({
        canceled_at: payment?.canceled_at,
        status: payment?.data?.['status'],
        logs,
        posts: paypal.calls.slice(callsBefore).flatMap(({ method, path }) => (method === 'POST' ? [path] : [])),
      }).toEqual({
        canceled_at: ANY_DATE,
        status: 'VOIDED',
        logs: [stringMatching(/^info \[paypal\] reconciliation voided authorization AUTH1/)],
        posts: ['/v2/payments/authorizations/AUTH1/void'],
      });
    });

    async function lockRecorder(keys: string[]) {
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      const advisoryLocks = await advisoryLocksByKeyOf(getContainer(), keys);
      // oxlint-disable-next-line vitest/no-restricted-vi-methods -- number and keys of the locks, spy on the real locking module
      const acquire = vi.spyOn(locking, 'acquire');
      const isRefused = (key: string) =>
        locking.acquire(key, { ownerId: PROBE }).then(
          async () => !(await locking.release(key, { ownerId: PROBE })),
          () => true,
        );
      return {
        held: async () => {
          const heldAdvisoryLocks = await advisoryLocksOf(getContainer());
          const refused = await Promise.all(keys.map(isRefused));
          return keys.filter(
            (key, index) => refused[index] || advisoryLocks.get(key)?.some((lock) => heldAdvisoryLocks.includes(lock)),
          );
        },
        acquired: () => acquire.mock.calls.flatMap(([key, args]) => (args?.ownerId === PROBE ? [] : [key])),
      };
    }

    async function voidUnderRecordedLocks(paypal: ReturnType<typeof fakePayPal>, keys: string[]) {
      const locks = await lockRecorder(keys);
      const heldAtVoids: string[][] = [];
      authorizeAtPayPal(paypal, 3, async () => void heldAtVoids.push(await locks.held()));
      await reconcile(getContainer());
      return {
        voids: voidRequestsOf(paypal),
        acquired: locks.acquired(),
        heldAtVoids,
        heldAfter: await locks.held(),
      };
    }

    it('voids an authorization without an order under the lock of the cart completion', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      const { id: sessionId } = await startPayPalSession(api, store, cartId);
      const { payment_collection_id: collectionId } = await getContainer()
        .resolve(Modules.PAYMENT)
        .retrievePaymentSession(sessionId);
      const runKeys = ['paypal-reconciliation', `paypal-reconciliation:${sessionId}`];

      expect(
        await voidUnderRecordedLocks(paypal, [...runKeys, cartId, `paypal:payment-collection:${collectionId}`]),
      ).toEqual({ voids: ONE_VOID, acquired: [cartId], heldAtVoids: [[...runKeys, cartId]], heldAfter: [] });
    });

    it('voids an authorization of a cartless collection under the plugin key of the collection', async () => {
      const paypal = fakePayPal();
      const { collectionId, sessionId } = await cartlessSession(getContainer());
      const keys = [
        'paypal-reconciliation',
        `paypal-reconciliation:${sessionId}`,
        `paypal:payment-collection:${collectionId}`,
      ];

      expect(await voidUnderRecordedLocks(paypal, keys)).toEqual({
        voids: ONE_VOID,
        acquired: [`paypal:payment-collection:${collectionId}`],
        heldAtVoids: [keys],
        heldAfter: [],
      });
    });

    it('keeps the authorization of a cart that was completed while the run read PayPal', async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      authorizeAtPayPal(paypal, 3);
      const completions: string[] = [];
      let orderReads = 0;
      paypal.routes[`GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`] = async () => {
        if (++orderReads === 2) {
          completions.push(completionBody.parse((await completeCart(api, store, cartId)).data).type);
        }
        return { body: paypal.orderBody() };
      };

      const { kinds } = await reconcile(getContainer());

      const [payment] = await storedPayments(getContainer(), (await paymentOfCart(getContainer(), cartId)).id);
      expect({
        completions,
        order: (await sessionsOfCart(getContainer(), cartId)).order,
        canceled_at: payment?.canceled_at,
        voids: voidRequestsOf(paypal),
        kinds,
      }).toEqual({
        completions: ['order'],
        order: { id: stringMatching(/^order_/) },
        canceled_at: null,
        voids: [],
        kinds: [],
      });
    });

    it('ends the run when a webhook was refused its session while PayPal had not answered yet', async () => {
      const container = getContainer();
      const { paypal, sessionId } = await authorizedPayment(container);
      const logged = loggedFromNow();
      const refused = `lock paypal-reconciliation:${sessionId} not acquired`;
      let orderReads = 0;
      paypal.routes[`GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`] = async () => {
        if (++orderReads === 1) {
          await container.resolve<IEventBusModuleService>(Modules.EVENT_BUS).emit({
            name: 'paypal.reconcile-session',
            data: { session_ids: [sessionId], paypal_ids: [] },
          });
          await eventually(() =>
            Promise.resolve(logged('warn').some((message) => message.includes(refused)) || undefined),
          );
        }
        return { body: paypal.orderBody() };
      };

      const ended = await endsWithin(container, runReconciliationJob(container), 15);

      expect({ ended, voids: voidRequestsOf(paypal) }).toEqual({ ended: true, voids: ONE_VOID });
    });

    it('finds the session by a PayPal id when the event names no session, such as a refund Medusa made', async () => {
      const container = getContainer();
      const { paypal, collectionId, sessionId, paymentId } = await authorizedPayment(container);
      await linkOrder(container, collectionId);
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
      const created_at = hoursAgo(OUTSIDE_HOURLY_WINDOWS_HOURS);
      await pg('payment_session').where({ id: sessionId }).update({ created_at });
      await pg('payment').where({ id: paymentId }).update({ created_at });
      paypal.state.payments = {
        authorizations: [{ ...authorizationOf('VOIDED'), id: 'AUTH1', amount: paypal.amount() }],
      };

      const logged = loggedFromNow();

      const { kinds, logs } = await reportsDuring(container, async () => {
        await container.resolve<IEventBusModuleService>(Modules.EVENT_BUS).emit({
          name: 'paypal.reconcile-session',
          data: { session_ids: [], paypal_ids: ['REF1', 'AUTH1'] },
        });
        await eventually(() =>
          Promise.resolve(logged('error').some((message) => message.includes('ALERT reconciliation')) || undefined),
        );
        const untilRunEnds = () =>
          container
            .resolve<ILockingModule>(Modules.LOCKING)
            .execute(`paypal-reconciliation:${sessionId}`, () => Promise.resolve(), { timeout: 30 });
        await untilRunEnds();
      });

      expect({ kinds, outcomes: outcomesOf(logs) }).toEqual({
        kinds: ['authorization-lost-at-paypal'],
        outcomes: ['authorization-lost-at-paypal'],
      });
    });
  },
});
