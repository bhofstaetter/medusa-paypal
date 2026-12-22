import { describe, expect, it } from 'vitest';

import { sendThroughGuards, shopOf } from './guarded-request';

const { container } = shopOf({});

const answerWith = (metadata: object) => ({
  order: { id: 'order_1', payment_collections: [{ id: 'paycol_1', metadata }] },
});

describe('run of a workflow by its id in the admin', () => {
  it.each(['run', 'steps/success', 'steps/failure'] as const)(
    'refuses %s of a workflow that moves PayPal money past the checks of the plugin and lets others through',
    async (action) => {
      const requestFor = (workflow: string) =>
        sendThroughGuards(`POST /admin/workflows-executions/${workflow}/${action}`, { container });

      await expect(requestFor('refund-payment-workflow')).rejects.toThrow('can capture or refund a PayPal payment');
      expect((await requestFor('create-products')).sent).toEqual([{}]);
    },
  );
});

describe('store answers with payment collections', () => {
  it.each([
    'GET /store/carts/cart_1',
    'POST /store/carts',
    'GET /store/orders',
    'GET /store/orders/order_1',
    'POST /store/orders/order_1/transfer/request',
  ] as const)('%s hides the token of a payment link and nothing else', async (request) => {
    const answer = answerWith({ payment_link_token: 'secret', note: 'kept' });

    const { sent } = await sendThroughGuards(request, { container, answer });

    expect(sent).toEqual([answerWith({ note: 'kept' })]);
  });
});
