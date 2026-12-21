import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { describe, expect, it } from 'vitest';

import { stringMatching } from '../src/providers/paypal/_testing';
import {
  ANY_DATE,
  ONE_VOID,
  hoursAgo,
  paymentOfCanceledOrder,
  reconcile,
  storedPayments,
  voidRequestsOf,
} from './authorization-void-rows';
import { PAYPAL_ORDER_ID } from './helpers';

// Read by examples/backend/medusa-config.ts when the runner loads it: PayPal orders get intent AUTHORIZE
process.env['PAYPAL_AUTO_CAPTURE'] = 'false';

const sqlOf = (container: MedusaContainer) => container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
type Ids = Pick<Awaited<ReturnType<typeof paymentOfCanceledOrder>>, 'orderId' | 'paymentId'>;
type Change = (sql: ReturnType<typeof sqlOf>, ids: Ids) => Promise<unknown>;

const CHANGES: [name: string, change: Change][] = [
  [
    'the order is restored',
    async (sql, { orderId }) => sql('order').where({ id: orderId }).update({ status: 'pending', canceled_at: null }),
  ],
  [
    'the payment is captured',
    async (sql, { paymentId }) =>
      sql('payment')
        .where({ id: paymentId })
        .update({ captured_at: hoursAgo(1) }),
  ],
  [
    'the payment is canceled',
    async (sql, { paymentId }) =>
      sql('payment')
        .where({ id: paymentId })
        .update({ canceled_at: hoursAgo(1) }),
  ],
  ['the payment disappears', async (sql, { paymentId }) => sql('payment').where({ id: paymentId }).del()],
  [
    'a capture row appears',
    async (sql, { paymentId }) =>
      sql('capture').insert({
        id: 'capt_1',
        payment_id: paymentId,
        amount: 110,
        raw_amount: { value: '110', precision: 20 },
        created_at: hoursAgo(0.1),
      }),
  ],
];

medusaIntegrationTestRunner({
  testSuite: ({ getContainer }) => {
    describe('voiding the authorization of a canceled order', () => {
      it('voids an open authorization through the payment module and reports nothing', async () => {
        const { paypal, paymentId } = await paymentOfCanceledOrder(getContainer());

        const { kinds, logs } = await reconcile(getContainer());

        const [payment] = await storedPayments(getContainer(), paymentId);
        expect({
          canceled_at: payment?.canceled_at,
          status: payment?.data?.['status'],
          voids: voidRequestsOf(paypal),
          kinds,
          logs,
        }).toEqual({
          canceled_at: ANY_DATE,
          status: 'VOIDED',
          voids: ONE_VOID,
          kinds: [],
          logs: [stringMatching(/^info \[paypal\] reconciliation voided authorization AUTH1 .*its order is canceled$/)],
        });
      });

      it('voids the open authorization of a payment link on a canceled order', async () => {
        const { paypal, paymentId } = await paymentOfCanceledOrder(getContainer(), { payment_link_token: 'token' });

        await reconcile(getContainer());

        const [payment] = await storedPayments(getContainer(), paymentId);
        expect({ canceled_at: payment?.canceled_at, voids: voidRequestsOf(paypal) }).toEqual({
          canceled_at: ANY_DATE,
          voids: ONE_VOID,
        });
      });

      it.each(CHANGES)(
        'neither voids nor alerts when %s between the first read and the void',
        async (_name, change) => {
          const { paypal, ...ids } = await paymentOfCanceledOrder(getContainer());
          const original = await storedPayments(getContainer(), ids.paymentId);
          let changed: typeof original | undefined;
          paypal.routes[`GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`] = async () => {
            if (!changed) {
              await change(sqlOf(getContainer()), ids);
              changed = await storedPayments(getContainer(), ids.paymentId);
            }
            return { body: paypal.orderBody() };
          };

          const { kinds } = await reconcile(getContainer());

          expect(changed).toBeDefined();
          expect({
            payments: await storedPayments(getContainer(), ids.paymentId),
            voids: voidRequestsOf(paypal),
            kinds,
          }).toEqual({ payments: changed, voids: [], kinds: [] });
        },
      );

      it('has no effect on a second run once the payment is canceled', async () => {
        const { paypal, paymentId } = await paymentOfCanceledOrder(getContainer());

        const first = await reconcile(getContainer());
        const afterFirst = await storedPayments(getContainer(), paymentId);
        const second = await reconcile(getContainer());

        expect(afterFirst).toMatchObject([{ canceled_at: ANY_DATE }]);
        expect({
          payments: await storedPayments(getContainer(), paymentId),
          voids: voidRequestsOf(paypal),
          kinds: [...first.kinds, ...second.kinds],
        }).toEqual({ payments: afterFirst, voids: ONE_VOID, kinds: [] });
      });
    });
  },
});
