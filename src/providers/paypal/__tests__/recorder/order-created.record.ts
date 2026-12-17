import { it } from 'vitest';

import { recordScenario, sandboxService, settled } from './record';

const NOT_A_PAYPAL_ORDER = '0000000000000000X';

// An order the buyer never approved: creating, reading and updating it, and PayPal's refusals around it
it('order-created', async () => {
  await recordScenario('order-created', async ({ client, sessionId, step }) => {
    const service = sandboxService({ auto_capture: false });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    const orderPath = `/v2/checkout/orders/${id}`;
    await step('get order', () => client.request('get order', 'GET', orderPath));
    const authorize = (requestId: string) =>
      client.request('authorize order', 'POST', `${orderPath}/authorize`, { requestId, representation: true });
    await step('authorize unapproved', () => settled(authorize(`${session_id}-authorize`)));
    await step('authorize declined', () => settled(authorize(`${session_id}-authorize-declined`)), {
      mockResponse: { mock_application_codes: 'INSTRUMENT_DECLINED' },
    });
    await step('authorize server error', () => settled(authorize(`${session_id}-authorize-500`)), {
      mockResponse: { mock_application_codes: 'INTERNAL_SERVER_ERROR' },
    });
    await step('authorize in progress', () => settled(authorize(`${session_id}-authorize-409`)), {
      mockResponse: { mock_application_codes: 'PREVIOUS_REQUEST_IN_PROGRESS' },
    });
    await step('update amount', () =>
      service.updatePayment({
        amount: 11,
        currency_code: 'eur',
        data: { session_id, paypal_order_id: id, currency_code: 'EUR', amount: '10.50' },
      }),
    );
    await step('get order unknown', () =>
      settled(client.request('get order', 'GET', `/v2/checkout/orders/${NOT_A_PAYPAL_ORDER}`)),
    );
  });
});

// The order body the provider sends with the cart's items and shipping address, intent CAPTURE
it('order-created-with-details', async () => {
  await recordScenario('order-created-with-details', async ({ sessionId, step }) => {
    const service = sandboxService({ auto_capture: true });
    const session_id = sessionId('payses_1');
    await step('create order', () =>
      service.initiatePayment({
        amount: 10.5,
        currency_code: 'eur',
        data: {
          session_id,
          paypal_checkout: {
            shipping_address: {
              first_name: 'Erika',
              last_name: 'Muster',
              address_1: 'Musterstrasse 1',
              address_2: null,
              city: 'Berlin',
              province: null,
              postal_code: '10115',
              country_code: 'de',
            },
            items: [{ title: 'Ofen', quantity: 1, unit_price: '10' }],
            totals: { item_subtotal: '10', shipping_subtotal: '0.50', discount_subtotal: '0' },
          },
        },
      }),
    );
  });
});
