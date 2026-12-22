import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../../../../../providers/paypal/_testing';
import { containerOf } from '../../../../../../workflows/payment-links/_testing';
import { configRegistrationOf, providerEntryOf } from '../../../../../../workflows/paypal-checkout/_testing';
import {
  ORDER_PATH,
  inMemoryLocking,
  voidedAtPayPal,
} from '../../../../../../workflows/paypal-reconciliation/_testing';
import { shopOf } from '../../../../../__tests__/guarded-request';
import { POST } from '../route';

const CANCELED_AT = '2026-01-10T12:00:00Z';

const stuckLinkCollection = {
  id: 'paycol_1',
  status: 'authorized',
  amount: 40,
  currency_code: 'eur',
  metadata: { payment_link_token: 'tok' },
  cart: null,
  payments: [{ id: 'pay_1', provider_id: 'pp_paypal_paypal', data: { paypal_order_id: 'ORDER1' } }],
  order: { id: 'order_1', canceled_at: null },
};

function call(collection: object = stuckLinkCollection, locking = inMemoryLocking()) {
  const info: string[] = [];
  const query = {
    graph: () => Promise.resolve({ data: [collection] }),
  };
  const registrations: Record<string, unknown> = {
    ...configRegistrationOf(providerEntryOf()),
    [ContainerRegistrationKeys.QUERY]: query,
    [ContainerRegistrationKeys.LOGGER]: {
      info: (message: string) => info.push(message),
      warn: () => {},
      error: () => {},
    },
    [Modules.LOCKING]: locking,
  };
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  const req = { params: { id: 'paycol_1' }, scope: containerOf(registrations) };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake request and response fill only what the handler uses
  const result = POST(req as never, { json, status } as never);
  return { result, info, json, status };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('POST /admin/payment-links/:id/abandon', () => {
  it('answers a lock conflict with 409 and the admin busy message', async () => {
    const locking = inMemoryLocking();
    await locking.acquire('paypal:payment-collection:paycol_1', { ownerId: 'another request' });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] }).setTimerTickMode('nextTimerAsync');

    const { result, json, status, info } = call(stuckLinkCollection, locking);
    await result;

    const message = 'The payment is being processed by another request. Please try again shortly.';
    expect({ status: status.mock.calls, body: json.mock.calls, logged: info }).toEqual({
      status: [[409]],
      body: [[{ code: 'payment_link_busy', type: 'conflict', message }]],
      logged: [message],
    });
  });

  it('answers a refusal with its own text', async () => {
    const canceled = { ...stuckLinkCollection, order: { id: 'order_1', canceled_at: '2026-01-01T00:00:00Z' } };
    const { result, json, status } = call(canceled);
    await result;

    expect({ status: status.mock.calls, body: json.mock.calls }).toEqual({
      status: [[409]],
      body: [
        [{ code: 'payment_link_conflict', type: 'conflict', message: 'The order is canceled. Nothing was changed.' }],
      ],
    });
  });

  it('rethrows other errors to Medusa', async () => {
    const { result, json } = call({ ...stuckLinkCollection, order: null });

    await expect(result).rejects.toThrow('Payment link not found');
    expect(json.mock.calls).toEqual([]);
  });

  it('cancels the payment and the collection PayPal no longer pays and names the collection', async () => {
    mockPayPal({ [ORDER_PATH]: voidedAtPayPal });
    const payment = {
      id: 'pay_1',
      provider_id: 'pp_paypal_paypal',
      canceled_at: null,
      data: { paypal_order_id: 'ORDER1' },
    };
    const collection = { ...stuckLinkCollection, payments: [payment] };
    const { container } = shopOf(
      { payment_collection: [collection], order: [{ id: 'order_1', summary: { pending_difference: 0 } }] },
      {
        cancelPayment: (id: string) =>
          Promise.resolve(id === payment.id && Object.assign(payment, { canceled_at: CANCELED_AT })),
        updatePaymentCollections: (id: string, { status }: Pick<typeof collection, 'status'>) =>
          Promise.resolve(id === collection.id && Object.assign(collection, { status })),
      },
    );
    const json = vi.fn<(body: object) => void>();

    await Reflect.apply(POST, undefined, [{ params: { id: 'paycol_1' }, scope: container }, { json }]);

    expect({ body: json.mock.calls, canceled_at: payment.canceled_at, status: collection.status }).toEqual({
      body: [[{ payment_collection_id: 'paycol_1' }]],
      canceled_at: CANCELED_AT,
      status: 'canceled',
    });
  });
});
