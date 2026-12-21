import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import { errorBody, VERIFIED } from '../src/providers/paypal/_testing';
import type { Call } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  createCart,
  eventually,
  fakePayPal,
  loggedFromNow,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
  webhookEvent,
} from './helpers';
import { apiOf } from './http';

const VERIFY = '/v1/notifications/verify-webhook-signature';
// One run of the webhook asks PayPal three times (the client's own retries)
const CALLS_PER_RUN = 3;
// Medusa's 5 s delay, the example's 60 s backoff before the second run, and the run itself
const RETRIED_WITHIN_MS = 90_000;

const EVENT_ID = 'WH-RETRY';

const callsTo = (paypal: ReturnType<typeof fakePayPal>, suffix: string) =>
  paypal.calls.filter((call) => call.path.endsWith(suffix)).length;
// Redis keeps the queues of earlier apps; a job left there runs in this app and asks PayPal too
const verification = z.object({ webhook_event: z.object({ id: z.unknown() }).nullish() });
const isOwnVerification = (call: Call) =>
  call.path.endsWith(VERIFY) &&
  verification.safeParse(JSON.parse(call.body ?? '{}')).data?.webhook_event?.id === EVENT_ID;
const verificationsOf = (paypal: ReturnType<typeof fakePayPal>) => paypal.calls.filter(isOwnVerification).length;

// PayPal's signature check is down for the first run of the webhook, then answers again
medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    const approvedOnce = async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      let checks = 0;
      paypal.routes[`POST ${VERIFY}`] = (call) =>
        isOwnVerification(call) && (checks += 1) <= CALLS_PER_RUN
          ? { status: 503, body: errorBody('SERVICE_UNAVAILABLE') }
          : { body: VERIFIED };
      const hook = await api.post(
        '/hooks/payment/pp_paypal_paypal',
        webhookEvent(EVENT_ID, 'CHECKOUT.ORDER.APPROVED', paypal.orderBody()),
        { headers: SIGNED_HEADERS },
      );
      expect(hook.status).toBe(200);
      // such a left job: the approval of a session this app does not know
      const [unit] = paypal.orderBody().purchase_units;
      const foreign = { ...paypal.orderBody(), purchase_units: [{ ...unit, custom_id: 'payses_of_another_app' }] };
      await api.post('/hooks/payment/pp_paypal_paypal', webhookEvent('WH-LEFT', 'CHECKOUT.ORDER.APPROVED', foreign), {
        headers: SIGNED_HEADERS,
      });
      return { paypal, cartId };
    };
    it.runIf(process.env['REDIS_URL'])(
      'places the order once when the Redis event bus runs the webhook again after PayPal was unreachable',
      async () => {
        const { paypal, cartId } = await approvedOnce();
        const anyId: unknown = expect.any(String);

        const cart = await eventually(async () => {
          const read = await sessionsOfCart(getContainer(), cartId);
          return read.payment_collection.payment_sessions[0]?.payment?.captured_at ? read : undefined;
        }, RETRIED_WITHIN_MS);

        expect({
          order: cart.order,
          verifications: verificationsOf(paypal),
          captures: callsTo(paypal, '/capture'),
        }).toEqual({ order: { id: anyId }, verifications: CALLS_PER_RUN + 1, captures: 1 });
      },
      RETRIED_WITHIN_MS + 30_000,
    );

    it.skipIf(process.env['REDIS_URL'])('drops the webhook without Redis, as Medusa does not retry it', async () => {
      const logged = loggedFromNow();
      const { paypal, cartId } = await approvedOnce();

      // Medusa's local event bus logs the thrown error and ends there
      await eventually(() =>
        Promise.resolve(
          logged('error').some((message) => message.includes('payment.webhook_received')) ? true : undefined,
        ),
      );
      const cart = await sessionsOfCart(getContainer(), cartId);
      expect({
        order: cart.order,
        verifications: verificationsOf(paypal),
        captures: callsTo(paypal, '/capture'),
      }).toEqual({ order: undefined, verifications: CALLS_PER_RUN, captures: 0 });
    });
  },
});
