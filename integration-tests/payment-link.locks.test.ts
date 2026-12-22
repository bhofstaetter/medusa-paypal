import { executeLocked } from '@bhofstaetter/medusa-paypal/paypal-checkout';
import type { ILockingModule } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';
import { updateRegionsWorkflow } from '@medusajs/medusa/core-flows';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it, vi } from 'vitest';

import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';
import { stringContaining } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  PAYPAL_PROVIDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loginAsAdmin,
  paymentOfCart,
  seedStore,
  startPayPalSession,
} from './helpers';
import type { Store } from './helpers';
import { apiOf, medusaErrorBody, orderBody, paymentCollectionBody } from './http';
import { holdPaymentLinkLock, holdRefundLock } from './lock-holders';
import { runReconciliationJob } from './reconciliation-job.mts';

const HANG_UP_REACHES_SERVER_MS = 500;
const rejected = z.object({ response: z.object({ status: z.number(), data: z.unknown() }) });
const answerOf = (error: unknown) => rejected.parse(error).response;
const refusedAsBusy = z.object({
  status: z.literal(409),
  data: z.object({ code: z.literal('payment_refund_busy'), message: z.string().startsWith('2 refunds') }),
});

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    async function paidPayPalCartWithRefundAnswer(store: Store, paypal: ReturnType<typeof fakePayPal>) {
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      await completeCart(api, store, cartId);
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswer;
      return cartId;
    }

    it('answers 409 payment_link_busy while another request holds the lock of the payment link', async () => {
      const container = getContainer();
      const headers = await loginAsAdmin(api, container);
      const release = await holdPaymentLinkLock(container, 'pay_col_busy');

      const busy = await api.post('/admin/payment-links/pay_col_busy/abandon', {}, { headers }).catch(answerOf);
      await release();

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_link_busy',
          type: 'conflict',
          message: 'The payment is being processed by another request. Please try again shortly.',
        },
      ]);
    }, 30_000);

    it.each(['paypal', 'complete'])(
      'answers 409 payment_link_busy on POST /store/payment-links/:id/%s while another request holds the lock',
      async (route) => {
        const container = getContainer();
        const store = await seedStore(container);
        const release = await holdPaymentLinkLock(container, 'pay_col_busy_store');

        const busy = await api
          .post(`/store/payment-links/pay_col_busy_store/${route}`, { token: 'token' }, { headers: store.headers })
          .catch(answerOf);
        await release();

        expect([busy.status, busy.data]).toMatchObject([409, { code: 'payment_link_busy', type: 'conflict' }]);
      },
      60_000,
    );

    it('tells the caller of a refund that another refund of the payment is still running', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const payment = await paymentOfCart(container, await paidPayPalCartWithRefundAnswer(store, paypal));
      const headers = await loginAsAdmin(api, container);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      let finishOtherRefund: (() => void) | undefined;
      const otherRefund = new Promise<void>((resolve) => (finishOtherRefund = resolve));
      const holding = new Promise<void>((held) => {
        void locking.execute(`payment-refund:${payment.id}`, () => (held(), otherRefund), { timeout: 5 });
      });
      await holding;

      const busy = await api.post(`/admin/payments/${payment.id}/refund`, { amount: 1 }, { headers }).catch(answerOf);
      finishOtherRefund?.();

      expect([busy.status, busy.data]).toEqual([
        409,
        {
          code: 'payment_refund_busy',
          type: 'conflict',
          message: stringContaining(`Another refund of payment ${payment.id} is still running`),
        },
      ]);
      expect(paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund')).toEqual([]);
    }, 90_000);

    it('does not start a refund whose caller hung up while it waited for another refund of the payment', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await paidPayPalCartWithRefundAnswer(store, paypal);
      const payment = await paymentOfCart(container, cartId);
      const headers = await loginAsAdmin(api, container);
      const finishOtherRefund = await holdRefundLock(container, payment.id);
      const locking = container.resolve<ILockingModule>(Modules.LOCKING);
      const key = `payment-refund:${payment.id}`;
      // oxlint-disable-next-line vitest/no-restricted-vi-methods -- number and keys of the locks, spy on the real locking module
      const execute = vi.spyOn(locking, 'execute');
      const hangUp = new AbortController();
      const refund = () =>
        api
          .post(
            `/admin/payments/${payment.id}/refund`,
            { amount: 30 },
            { headers, signal: hangUp.signal, validateStatus: () => true },
          )
          .catch((error: unknown) => error);
      const callers = [refund(), refund()];
      await eventually(async () => {
        const probe = refund();
        callers.push(probe);
        const answer = await Promise.race([probe, new Promise((resolve) => setTimeout(resolve, 200))]);
        return refusedAsBusy.safeParse(answer).success || undefined;
      }, 30_000);
      hangUp.abort();
      await Promise.all(callers);
      await new Promise((resolve) => setTimeout(resolve, HANG_UP_REACHES_SERVER_MS));
      await finishOtherRefund();
      await eventually(() => Promise.resolve(execute.mock.calls.length >= 2 || undefined));
      await Promise.allSettled(execute.mock.results.map(({ value }): unknown => value));
      const timeForAnotherAdmittedRefundToAsk = new Promise((resolve) =>
        setTimeout(resolve, HANG_UP_REACHES_SERVER_MS),
      );
      await timeForAnotherAdmittedRefundToAsk;
      const keys = execute.mock.calls.map(([called]) => called);
      execute.mockRestore();
      await locking.execute(key, () => Promise.resolve(), { timeout: 30 });

      const oneLockForEachOfTheTwoAdmittedRefunds = [key, key];
      expect(keys).toEqual(oneLockForEachOfTheTwoAdmittedRefunds);
      expect(paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund')).toEqual([]);
      expect((await paymentOfCart(container, cartId)).refunds).toEqual([]);
    }, 90_000);

    // Postgres locking: each waiting refund holds one of 10 pool connections; 10 at once exhausted the pool before the limit
    it('runs at most 2 admin refunds of PayPal payments at once and refuses the others at once', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const headers = await loginAsAdmin(api, container);
      const cartIds: string[] = [];
      let paypal = fakePayPal();
      for (let i = 0; i < 10; i++) {
        paypal = fakePayPal();
        // oxlint-disable-next-line no-await-in-loop -- one checkout per fake PayPal order
        cartIds.push(await paidPayPalCartWithRefundAnswer(store, paypal));
      }
      const payments = await Promise.all(cartIds.map(async (cartId) => (await paymentOfCart(container, cartId)).id));
      let running = 0;
      let mostAtOnce = 0;
      paypal.routes['POST /v2/payments/captures/CAP1/refund'] = async (call) => {
        mostAtOnce = Math.max(mostAtOnce, ++running);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        running--;
        return paypal.refundAnswer(call);
      };

      const run = runReconciliationJob(container).then(() => 'done');
      const refunds = Promise.all(
        payments.map(async (id: string) => {
          const { status, data } = await api.post(
            `/admin/payments/${id}/refund`,
            { amount: 1 },
            { headers, validateStatus: () => true, timeout: 30_000 },
          );
          return { status, data };
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      const probeStart = Date.now();
      const probe = await api.get('/store/regions', { headers: store.headers, timeout: 30_000 });
      const probeMs = Date.now() - probeStart;
      const answers = await refunds;
      const refunded = answers.filter(({ status }) => status === 200).length;
      const rows = await Promise.all(cartIds.map(async (cartId) => (await paymentOfCart(container, cartId)).refunds));

      expect({
        refunded: refunded >= 2,
        refused: answers.filter(({ status }) => status !== 200),
        mostAtOnce,
        paypalRefunds: paypal.calls.filter((call) => call.path === '/v2/payments/captures/CAP1/refund').length,
        rows: rows.flat().length,
        probe: [probe.status, probeMs < 10_000],
        run: await run,
      }).toEqual({
        refunded: true,
        refused: Array.from({ length: 10 - refunded }, () => ({
          status: 409,
          data: {
            code: 'payment_refund_busy',
            type: 'conflict',
            message:
              '2 refunds of PayPal payments are already running or waiting in this server process, this refund was not started; retry in a few seconds, with the same idempotency key if you sent one',
          },
        })),
        mostAtOnce: 2,
        paypalRefunds: refunded,
        rows: refunded,
        probe: [200, true],
        run: 'done',
      });
    }, 300_000);

    it("leaves the refund of another provider's payment to Medusa: no refund lock, a canceled order is refused", async () => {
      const container = getContainer();
      const store = await seedStore(container);
      await updateRegionsWorkflow(container).run({
        input: {
          selector: { id: store.regionId },
          update: { payment_providers: [PAYPAL_PROVIDER_ID, 'pp_system_default'] },
        },
      });
      const headers = await loginAsAdmin(api, container);
      const cartId = await createCart(api, store);
      const { data } = await api.post('/store/payment-collections', { cart_id: cartId }, { headers: store.headers });
      await api.post(
        `/store/payment-collections/${paymentCollectionBody.parse(data).payment_collection.id}/payment-sessions`,
        { provider_id: 'pp_system_default' },
        { headers: store.headers },
      );
      const placed = await completeCart(api, store, cartId);
      const payment = await paymentOfCart(container, cartId);
      await api.post(`/admin/payments/${payment.id}/capture`, {}, { headers });
      const orderId = orderBody.parse(placed.data).order.id;
      await container.resolve(Modules.ORDER).cancel(orderId);
      const releaseRefundLock = await holdRefundLock(container, payment.id);
      // oxlint-disable-next-line vitest/no-restricted-vi-methods -- number and keys of the locks, spy on the real locking module
      const execute = vi.spyOn(container.resolve<ILockingModule>(Modules.LOCKING), 'execute');

      const refund = await api.post(
        `/admin/payments/${payment.id}/refund`,
        { amount: 5 },
        { headers, validateStatus: () => true },
      );
      const keys = execute.mock.calls.map(([key]) => key);
      execute.mockRestore();
      await releaseRefundLock();

      expect({
        status: refund.status,
        message: medusaErrorBody.parse(refund.data).message,
        keys,
        refunds: (await paymentOfCart(container, cartId)).refunds,
      }).toEqual({
        status: 400,
        message: `Order with id ${orderId} has been canceled.`,
        keys: [],
        refunds: [],
      });
    });

    it('lets one of two payment link requests at once take the lock of the link, the other answers busy', async () => {
      const container = getContainer();
      const slowStep = createStep('hold-payment-link-lock', async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return new StepResponse(undefined);
      });
      const twoAtOnce = createWorkflow(
        'two-link-requests-at-once',
        (input: { payment_collection_id: string; timeout: number }) => {
          const lock = acquirePaymentLinkLockStep(input);
          slowStep();
          releasePaymentLinkLockStep(lock);
          return new WorkflowResponse(input);
        },
      );

      const results = await Promise.allSettled(
        [1, 2].map(() => twoAtOnce(container).run({ input: { payment_collection_id: 'pay_col_race', timeout: 0 } })),
      );

      expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
        reason: { type: 'conflict', code: 'payment_link_busy' },
      });
    });

    it('takes its lock the way Medusa does: excluded by a holder from acquire, free again after the job', async () => {
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      await locking.acquire('cart_lock_key', { ownerId: 'medusa-complete-cart', expire: 60 });

      const refused = await executeLocked(locking, 'cart_lock_key', () => Promise.resolve('ran'), { timeout: 0 }).catch(
        (error: unknown) => error,
      );
      await locking.release('cart_lock_key', { ownerId: 'medusa-complete-cart' });
      const ran = await executeLocked(locking, 'cart_lock_key', () => Promise.resolve('ran'), { timeout: 0 });
      await locking.acquire('cart_lock_key', { ownerId: 'medusa-complete-cart', expire: 60 });
      await locking.release('cart_lock_key', { ownerId: 'medusa-complete-cart' });

      expect({ refused: refused instanceof Error, ran }).toEqual({ refused: true, ran: 'ran' });
    });

    it('does not let an old holder release the lock of the new holder', async () => {
      const locking = getContainer().resolve<ILockingModule>(Modules.LOCKING);
      await locking.acquire('pay_col_owner', { ownerId: 'new', expire: 60 });

      await locking.release('pay_col_owner', { ownerId: 'old' });
      const stillHeld = await locking.acquire('pay_col_owner', { ownerId: 'third', expire: 60 }).then(
        () => false,
        () => true,
      );
      await locking.release('pay_col_owner', { ownerId: 'new' });

      expect(stillHeld).toBe(true);
    });
  },
});
