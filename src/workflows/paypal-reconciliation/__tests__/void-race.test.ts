import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { afterEach, expect, it, vi } from 'vitest';

import { ENV, NOW, authorization, graphOf, lockingOf, paymentRow, paypalOrder, sessionRow, setup } from '../_testing';
import { reconcilePayPalPayments } from '../index';

afterEach(() => {
  vi.unstubAllGlobals();
});

const VOID_PATH = '/v2/payments/authorizations/AUTH1/void';

function world(cart: { id: string } | null = { id: 'cart_1' }) {
  const row = sessionRow();
  const made = setup([row], { ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 3)] }) });
  const lockKeys: string[] = [];
  const graph = graphOf([row]);
  // the collection of the session belongs to a cart, as for every authorization without order
  made.registrations[ContainerRegistrationKeys.QUERY] = {
    graph: async (query: Parameters<typeof graph>[0]) =>
      query.entity === 'payment_collection' ? { data: [{ cart }] } : graph(query),
  };
  const locking = lockingOf();
  made.registrations[Modules.LOCKING] = {
    ...locking,
    acquire: async (key: string) => {
      if (!key.startsWith('paypal-reconciliation')) lockKeys.push(key);
      return locking.acquire(key);
    },
  };
  return { ...made, row, lockKeys };
}

it('voids an authorization without an order under the lock of the cart completion', async () => {
  const { container, fetchStub, requests, lockKeys } = world();
  vi.stubGlobal('fetch', fetchStub);

  await reconcilePayPalPayments(container, ENV, NOW);

  expect({ voids: requests.filter(({ url }) => url.endsWith(VOID_PATH)).length, lockKeys }).toEqual({
    voids: 1,
    lockKeys: ['cart_1'],
  });
});

it('voids an authorization of a cartless collection under the plugin key of the collection', async () => {
  const { container, fetchStub, requests, lockKeys, row } = world(null);
  vi.stubGlobal('fetch', fetchStub);

  await reconcilePayPalPayments(container, ENV, NOW);

  expect({ voids: requests.filter(({ url }) => url.endsWith(VOID_PATH)).length, lockKeys }).toEqual({
    voids: 1,
    lockKeys: [`paypal:payment-collection:${String((row['payment_collection'] as { id: string }).id)}`],
  });
});

it('keeps the authorization of a cart that was completed while the run read PayPal', async () => {
  const { container, fetchStub, requests, events, row } = world();
  let orderReads = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v2/checkout/orders/ORDER1') && ++orderReads === 2) {
      row['payment'] = paymentRow();
      row['payment_collection'] = { id: 'pay_col_1', order: { id: 'order_1' } };
    }
    return fetchStub(url, init);
  });

  await reconcilePayPalPayments(container, ENV, NOW);

  expect({ voids: requests.filter(({ url }) => url.endsWith(VOID_PATH)), events }).toEqual({ voids: [], events: [] });
});
