import type { Logger } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it, vi } from 'vitest';

import { errorBody, VERIFIED } from '../src/providers/paypal/__tests__/unrecordable';
import {
  PAYPAL_ORDER_ID,
  SIGNED_HEADERS,
  createCart,
  eventually,
  fakePayPal,
  seedStore,
  sessionsOfCart,
  startPayPalSession,
  webhookEvent,
} from './helpers';

const VERIFY = '/v1/notifications/verify-webhook-signature';
// One run of the webhook asks PayPal three times (the client's own retries)
const CALLS_PER_RUN = 3;
// Medusa's 5 s delay, the example's 60 s backoff before the second run, and the run itself
const RETRIED_WITHIN_MS = 90_000;

const callsTo = (paypal: ReturnType<typeof fakePayPal>, suffix: string) =>
  paypal.calls.filter((call) => call.path.endsWith(suffix)).length;

// PayPal's signature check is down for the first run of the webhook, then answers again
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    const approvedOnce = async () => {
      const store = await seedStore(getContainer());
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      let checks = 0;
      paypal.routes[`POST ${VERIFY}`] = () =>
        (checks += 1) <= CALLS_PER_RUN ? { status: 503, body: errorBody('SERVICE_UNAVAILABLE') } : { body: VERIFIED };
      const hook = await api.post(
        '/hooks/payment/pp_paypal_paypal',
        webhookEvent('WH-1', 'CHECKOUT.ORDER.APPROVED', paypal.orderBody()),
        { headers: SIGNED_HEADERS },
      );
      expect(hook.status).toBe(200);
      return { paypal, cartId };
    };
    it.runIf(process.env['REDIS_URL'])(
      'places the order once when the Redis event bus runs the webhook again after PayPal was unreachable',
      async () => {
        const { paypal, cartId } = await approvedOnce();

        const cart = await eventually(async () => {
          const read = await sessionsOfCart(getContainer(), cartId);
          return read.payment_collection.payment_sessions[0]?.payment?.captured_at ? read : undefined;
        }, RETRIED_WITHIN_MS);

        expect({
          order: cart.order,
          verifications: callsTo(paypal, VERIFY),
          captures: callsTo(paypal, '/capture'),
        }).toEqual({ order: { id: expect.any(String) }, verifications: CALLS_PER_RUN + 1, captures: 1 });
      },
      RETRIED_WITHIN_MS + 30_000,
    );

    it.skipIf(process.env['REDIS_URL'])('drops the webhook without Redis, as Medusa does not retry it', async () => {
      const errors = vi.spyOn(getContainer().resolve<Logger>(ContainerRegistrationKeys.LOGGER), 'error');
      const { paypal, cartId } = await approvedOnce();

      // Medusa's local event bus logs the thrown error and ends there
      await eventually(async () =>
        errors.mock.calls.some(([message]) => String(message).includes('payment.webhook_received')) ? true : undefined,
      );
      const cart = await sessionsOfCart(getContainer(), cartId);
      expect({
        order: cart.order,
        verifications: callsTo(paypal, VERIFY),
        captures: callsTo(paypal, '/capture'),
      }).toEqual({ order: undefined, verifications: CALLS_PER_RUN, captures: 0 });
    });
  },
});
