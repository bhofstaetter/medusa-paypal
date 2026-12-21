import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { afterEach, expect, it, vi } from 'vitest';

import { ENV, NOW, authorization, graphOf, paymentRow, paypalOrder, sessionRow, setup } from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { heldLocksOf, lockKeysOf } from './medusa-modules';

afterEach(() => {
  vi.unstubAllGlobals();
});

const VOID_PATH = '/v2/payments/authorizations/AUTH1/void';

function world(cart: { id: string } | null = { id: 'cart_1' }) {
  const row = sessionRow();
  const made = setup([row], { ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 3)] }) });
  const graph = graphOf([row]);
  const graphWithCartOfCollection = async (query: Parameters<typeof graph>[0]) =>
    query.entity === 'payment_collection' ? { data: [{ cart }] } : graph(query);
  made.registrations[ContainerRegistrationKeys.QUERY] = { graph: graphWithCartOfCollection };
  const lockKeys = lockKeysOf([row]);
  const heldAtVoids: string[][] = [];
  const fetchStub = async (url: string, init: RequestInit) => {
    if (url.endsWith(VOID_PATH)) {
      heldAtVoids.push(await heldLocksOf(made.locking, lockKeys));
    }
    return made.fetchStub(url, init);
  };
  const heldAfter = async () => heldLocksOf(made.locking, lockKeys);
  return { ...made, fetchStub, row, heldAtVoids, heldAfter };
}

it('voids an authorization without an order under the lock of the cart completion', async () => {
  const { container, fetchStub, requests, heldAtVoids, heldAfter } = world();
  vi.stubGlobal('fetch', fetchStub);

  await reconcilePayPalPayments(container, ENV, NOW);

  expect({
    voids: requests.filter(({ url }) => url.endsWith(VOID_PATH)).length,
    heldAtVoids,
    heldAfter: await heldAfter(),
  }).toEqual({
    voids: 1,
    heldAtVoids: [['paypal-reconciliation', 'cart_1', 'paypal-reconciliation:payses_1']],
    heldAfter: [],
  });
});

it('voids an authorization of a cartless collection under the plugin key of the collection', async () => {
  const { container, fetchStub, requests, heldAtVoids, heldAfter } = world(null);
  vi.stubGlobal('fetch', fetchStub);

  await reconcilePayPalPayments(container, ENV, NOW);

  expect({
    voids: requests.filter(({ url }) => url.endsWith(VOID_PATH)).length,
    heldAtVoids,
    heldAfter: await heldAfter(),
  }).toEqual({
    voids: 1,
    heldAtVoids: [['paypal-reconciliation', 'paypal-reconciliation:payses_1', 'paypal:payment-collection:pay_col_1']],
    heldAfter: [],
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
