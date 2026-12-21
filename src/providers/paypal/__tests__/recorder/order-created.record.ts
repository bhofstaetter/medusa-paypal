import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { recordScenario, sandboxService, settled } from './record';
import { requiredEnv } from './required-env';

const NOT_A_PAYPAL_ORDER = '0000000000000000X';

const token = (secret: string) =>
  fetch('https://api-m.sandbox.paypal.com/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${requiredEnv('PAYPAL_CLIENT_ID')}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

const checkout = (unitPrice: string) => ({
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
  items: [{ title: 'Ofen', quantity: 1, unit_price: unitPrice }],
  totals: { item_subtotal: unitPrice, shipping_subtotal: '0.50', discount_subtotal: '0' },
});

// An order the buyer never approved: creating, reading and updating it, and PayPal's refusals around it
it('order-created', async () => {
  await recordScenario('order-created', async ({ client, sessionId, step }) => {
    await step('token', () => token(requiredEnv('PAYPAL_CLIENT_SECRET')), { token: true });
    await step('token wrong secret', () => token('wrong-secret'), { token: true });
    const service = sandboxService({ auto_capture: false });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    const orderPath = `/v2/checkout/orders/${id}`;
    await step('get order', () => client.request('get order', 'GET', orderPath, { schema: z.unknown() }));
    const authorize = (requestId: string) =>
      client.request('authorize order', 'POST', `${orderPath}/authorize`, {
        schema: z.unknown(),
        requestId,
        representation: true,
      });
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
    // Orders without payment_source start as CREATED; the plugin never creates one, but its status checks accept it
    const legacy = await step('create order without payment source', () =>
      client.request('create order', 'POST', '/v2/checkout/orders', {
        schema: z.looseObject({ id: z.string() }),
        body: {
          intent: 'AUTHORIZE',
          purchase_units: [{ custom_id: session_id, amount: { currency_code: 'EUR', value: '10.50' } }],
        },
        requestId: `${session_id}-create-legacy`,
        representation: true,
      }),
    );
    await step('get order without payment source', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${legacy.id}`, { schema: z.unknown() }),
    );
    await step('get order unknown', () =>
      settled(client.request('get order', 'GET', `/v2/checkout/orders/${NOT_A_PAYPAL_ORDER}`, { schema: z.unknown() })),
    );
  });
});

// The order body the provider sends with the cart's items and shipping address, intent CAPTURE
it('order-created-with-details', async () => {
  await recordScenario('order-created-with-details', async ({ client, sessionId, step }) => {
    const service = sandboxService({ auto_capture: true });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({
        amount: 10.5,
        currency_code: 'eur',
        data: { session_id, paypal_checkout: checkout('10') },
      }),
    );
    // S3: a new amount alone on an order with items, as the plugin sent it before it added the breakdown
    await step('update amount without breakdown', () =>
      settled(
        client.request('update order', 'PATCH', `/v2/checkout/orders/${id}`, {
          schema: z.unknown(),
          body: [
            {
              op: 'replace',
              path: "/purchase_units/@reference_id=='default'/amount",
              value: { currency_code: 'EUR', value: '11.00' },
            },
          ],
        }),
      ),
    );
    await step('update amount', () =>
      service.updatePayment({
        amount: 11,
        currency_code: 'eur',
        data: {
          session_id,
          paypal_order_id: id,
          currency_code: 'EUR',
          amount: '10.50',
          paypal_checkout: checkout('10.50'),
        },
      }),
    );
    await step('get order updated', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${id}`, { schema: z.unknown() }),
    );
  });
});

// The order body with the options brand_name and soft_descriptor, and what PayPal makes of a soft descriptor
// longer than the 22 characters its answer schema allows
it('order-created-branded', async () => {
  await recordScenario('order-created-branded', async ({ client, sessionId, step }) => {
    const service = sandboxService({ auto_capture: true, brand_name: 'Muster Shop', soft_descriptor: 'MUSTER SHOP' });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await step('get order', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${id}`, { schema: z.unknown() }),
    );
    const long = await step('create order long soft descriptor', () =>
      client.request('create order', 'POST', '/v2/checkout/orders', {
        schema: z.looseObject({ id: z.string() }),
        body: {
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: session_id,
              amount: { currency_code: 'EUR', value: '10.50' },
              soft_descriptor: 'MUSTER SHOP ORDER 1234567890',
            },
          ],
        },
        requestId: `${session_id}-create-long`,
        representation: true,
      }),
    );
    await step('get order long soft descriptor', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${long.id}`, { schema: z.unknown() }),
    );
  });
});

// The order body with the options return_url and cancel_url, for the checkout that sends the buyer to PayPal's page
it('order-created-redirect', async () => {
  await recordScenario('order-created-redirect', async ({ client, sessionId, step }) => {
    const service = sandboxService({
      auto_capture: true,
      return_url: 'https://shop.example/paypal/return',
      cancel_url: 'https://shop.example/checkout',
    });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await step('get order', () =>
      client.request('get order', 'GET', `/v2/checkout/orders/${id}`, { schema: z.unknown() }),
    );
  });
});
