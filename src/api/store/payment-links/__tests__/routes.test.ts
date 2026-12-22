import type { MedusaContainer } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal, recordedOrder } from '../../../../providers/paypal/_testing';
import { ORDER_PATH } from '../../../../workflows/paypal-reconciliation/_testing';
import { shopOf } from '../../../__tests__/guarded-request';
import { POST as complete } from '../[id]/complete/route';
import { POST as startPayPal } from '../[id]/paypal/route';
import { GET as view } from '../[id]/route';

const TOKEN = 'token-1';
const NOT_FOUND = { type: 'not_found', message: 'Payment link not found' };
const CLOSED = {
  code: 'payment_link_conflict',
  type: 'conflict',
  message: 'This payment link is not open for payment. Please reload the page.',
};

function linkOf(status = 'not_paid') {
  const session = {
    id: 'payses_1',
    provider_id: 'pp_paypal_paypal',
    payment_collection_id: 'paycol_1',
    status: 'pending',
    amount: 25.5,
    currency_code: 'eur',
    data: { paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' },
  };
  const order = {
    id: 'order_1',
    display_id: 7,
    items: [{ id: 'item_1', title: 'Ofen', quantity: 1, total: 25.5 }],
  };
  const collection = {
    id: 'paycol_1',
    status,
    amount: 25.5,
    currency_code: 'eur',
    metadata: { payment_link_token: TOKEN },
    cart: null,
    payment_sessions: [session],
    order,
  };
  const paymentModule = {
    updatePaymentSession: ({ data }: Pick<typeof session, 'data'>) => Promise.resolve(Object.assign(session, { data })),
    authorizePaymentSession: () => {
      session.status = 'authorized';
      collection.status = 'authorized';
      return Promise.resolve({ id: 'pay_1' });
    },
    retrievePaymentSession: () => Promise.resolve({ ...session, payment: { id: 'pay_1' } }),
  };
  const rows = { payment_collection: [collection], payment_session: [session], order: [order] };
  return { ...shopOf(rows, paymentModule), paymentModule, session, collection };
}

type Handler = typeof view | typeof startPayPal | typeof complete;

async function call(
  handler: Handler,
  container: MedusaContainer,
  { headers = {}, body = {} }: { headers?: Record<string, string>; body?: object },
) {
  const sent: [number, unknown][] = [];
  const answerWith = (status: number) => ({ json: (answer: unknown) => void sent.push([status, answer]) });
  const req = { params: { id: 'paycol_1' }, headers, body, scope: container };
  await Reflect.apply(handler, undefined, [req, { status: answerWith, ...answerWith(200) }]);
  return sent;
}

beforeEach(() => {
  mockPayPal({ [ORDER_PATH]: { body: recordedOrder('CREATED') } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /store/payment-links/:id', () => {
  it('shows the link to the holder of its token in the header, without the token', async () => {
    const { container } = linkOf();

    expect(await call(view, container, { headers: { 'x-payment-link-token': TOKEN } })).toEqual([
      [
        200,
        {
          payment_link: {
            order_display_id: 7,
            currency_code: 'eur',
            amount: 25.5,
            status: 'open',
            items: [{ id: 'item_1', title: 'Ofen', quantity: 1, total: 25.5 }],
          },
        },
      ],
    ]);
  });

  it('answers a missing token like an unknown link', async () => {
    await expect(call(view, linkOf().container, {})).rejects.toMatchObject(NOT_FOUND);
  });
});

describe('POST /store/payment-links/:id/paypal', () => {
  it('answers with the PayPal order the buyer can still pay', async () => {
    const { container } = linkOf();

    expect(await call(startPayPal, container, { body: { token: TOKEN } })).toEqual([
      [200, { paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' }],
    ]);
  });

  it('answers a paid link with 409 and its own text, so that nobody pays twice', async () => {
    const { container } = linkOf('completed');

    expect(await call(startPayPal, container, { body: { token: TOKEN } })).toEqual([[409, CLOSED]]);
  });

  it('hands the error of a wrong token on to Medusa', async () => {
    await expect(call(startPayPal, linkOf().container, { body: { token: 'wrong' } })).rejects.toMatchObject(NOT_FOUND);
  });
});

describe('POST /store/payment-links/:id/complete', () => {
  it('authorizes the PayPal session of the link, stores how the buyer paid and answers paid', async () => {
    const { container, session, collection } = linkOf();

    const sent = await call(complete, container, { body: { token: TOKEN, paypal_funding_source: 'card' } });

    expect({ sent, session: session.status, collection: collection.status, data: session.data }).toEqual({
      sent: [[200, { status: 'paid' }]],
      session: 'authorized',
      collection: 'authorized',
      data: { paypal_order_id: 'ORDER1', intent: 'AUTHORIZE', funding_source: 'card' },
    });
  });

  it('answers with 409 when the webhook booked the payment during the completion, instead of the error of Medusa', async () => {
    const { container, collection, paymentModule } = linkOf();
    paymentModule.authorizePaymentSession = () => {
      collection.status = 'completed';
      return Promise.reject(new MedusaError(MedusaError.Types.INVALID_DATA, 'already authorized'));
    };

    expect(await call(complete, container, { body: { token: TOKEN } })).toEqual([[409, CLOSED]]);
  });

  it('hands the error of a wrong token on to Medusa', async () => {
    await expect(call(complete, linkOf().container, { body: { token: 'wrong' } })).rejects.toMatchObject(NOT_FOUND);
  });
});
