import { asValue } from '@medusajs/framework/awilix';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

import { errorBody, mockPayPal, order } from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import { cancelStuckPaymentLinkPaymentStep } from '../steps/cancel-stuck-payment';
import { reusablePaymentLinkSessionStep } from '../steps/reusable-session';

// A step runs only inside a workflow, so each test wraps it in a minimal one
const cancelWorkflow = createWorkflow(
  'cancel',
  (input: { payment_id: string; canceled: boolean }) => new WorkflowResponse(cancelStuckPaymentLinkPaymentStep(input)),
);
const reusableWorkflow = createWorkflow(
  'reusable',
  (input: { payment_collection_id: string; token: string }) =>
    new WorkflowResponse(reusablePaymentLinkSessionStep(input)),
);

function containerOf(registrations: Record<string, unknown>) {
  const container = createMedusaContainer();
  for (const [key, value] of Object.entries(registrations)) container.register(key, asValue(value));
  return container;
}

const runCancel = (canceled: boolean, cancelPayment: (id: string) => Promise<void>) =>
  cancelWorkflow(containerOf({ [Modules.PAYMENT]: { cancelPayment } })).run({
    input: { payment_id: 'pay_1', canceled },
  });

const failing = async () => {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'payment is captured');
};

describe('cancelStuckPaymentLinkPaymentStep', () => {
  it('cancels the payment in Medusa', async () => {
    const cancelPayment = vi.fn<(id: string) => Promise<void>>(async () => {});

    await runCancel(false, cancelPayment);

    expect(cancelPayment.mock.calls).toEqual([['pay_1']]);
  });

  it('leaves a payment alone that is already canceled', async () => {
    const cancelPayment = vi.fn<(id: string) => Promise<void>>(async () => {});

    await runCancel(true, cancelPayment);

    expect(cancelPayment.mock.calls).toEqual([]);
  });

  it('refuses with the reason when Medusa cannot cancel the payment', async () => {
    await expect(runCancel(false, failing)).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_conflict',
      message: 'The payment could not be canceled (payment is captured). Nothing was changed.',
    });
  });
});

const session = (overrides: Record<string, unknown> = {}) => ({
  id: 'payses_1',
  provider_id: 'pp_paypal_paypal',
  status: 'pending',
  amount: 25.5,
  currency_code: 'eur',
  data: { paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' },
  ...overrides,
});

describe('reusablePaymentLinkSessionStep', () => {
  const COLLECTION = 'paycol_1';

  async function run(sessions: unknown[], configured = true) {
    const registrations = {
      ...configRegistrationOf(...(configured ? [providerEntryOf()] : [])),
      [ContainerRegistrationKeys.QUERY]: {
        graph: async () => ({
          data: [
            {
              order_id: 'order_1',
              payment_collection: {
                id: COLLECTION,
                status: 'not_paid',
                amount: 25.5,
                currency_code: 'eur',
                metadata: { payment_link_token: 'tok' },
                payment_sessions: sessions,
              },
            },
          ],
        }),
      },
    };
    const { result } = await reusableWorkflow(containerOf(registrations)).run({
      input: { payment_collection_id: COLLECTION, token: 'tok' },
    });
    return result;
  }

  it.each(['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED'])(
    'reuses the session while the PayPal order is %s',
    async (status) => {
      const calls = mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order(status) } });

      await expect(run([session()])).resolves.toEqual({ paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' });
      expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
    },
  );

  it('refuses when PayPal has already completed the order', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED') } });

    await expect(run([session()])).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_conflict',
      message: 'PayPal has already completed the payment for this link. Please reload the page.',
    });
  });

  it('does not reuse an order that PayPal no longer knows', async () => {
    mockPayPal({
      'GET /v2/checkout/orders/ORDER1': { status: 404, body: errorBody('RESOURCE_NOT_FOUND') },
    });

    await expect(run([session()])).resolves.toBeNull();
  });

  it('does not reuse an order in another state such as voided', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('VOIDED') } });

    await expect(run([session()])).resolves.toBeNull();
  });

  it('does not reuse a session that no longer covers the open amount', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('CREATED') } });

    await expect(run([session({ amount: 10 })])).resolves.toBeNull();
  });

  it('passes on any other PayPal error', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { status: 500, body: errorBody('INTERNAL_SERVER_ERROR') } });

    await expect(run([session()])).rejects.toThrow('get order');
  });

  it.each([
    ['without a session', []],
    ['with a session that is not pending', [session({ status: 'authorized' })]],
    ['with session data without an order id', [session({ data: {} })]],
  ])('asks PayPal nothing %s', async (_name, sessions) => {
    const calls = mockPayPal({});

    await expect(run(sessions)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it('does not reuse the session when PayPal is not configured', async () => {
    const calls = mockPayPal({});

    await expect(run([session()], false)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });
});
