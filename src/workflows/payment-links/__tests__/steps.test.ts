import { asValue } from '@medusajs/framework/awilix';
import { ContainerRegistrationKeys, MedusaError, Modules, createMedusaContainer } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

import { errorBody, mockPayPal, order } from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import { cancelStuckPaymentLinkPaymentStep } from '../steps/cancel-stuck-payment';
import { issuePaymentLinkTokenStep } from '../steps/issue-token';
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

const issueWorkflow = createWorkflow(
  'issue',
  (input: { order_id: string }) => new WorkflowResponse(issuePaymentLinkTokenStep(input)),
);

function runIssue(sessions: Record<string, unknown>[]) {
  const updatePaymentCollections = vi.fn<(id: string, data: unknown) => Promise<void>>(async () => {});
  const collection = { id: 'paycol_1', status: 'not_paid', amount: 40, currency_code: 'eur', metadata: null };
  const query = {
    graph: async () => ({
      data: [{ id: 'order_1', payment_collections: [{ ...collection, payment_sessions: sessions }] }],
    }),
  };
  const run = issueWorkflow(
    containerOf({ [ContainerRegistrationKeys.QUERY]: query, [Modules.PAYMENT]: { updatePaymentCollections } }),
  ).run({ input: { order_id: 'order_1' } });
  return { run, updatePaymentCollections };
}

describe('issuePaymentLinkTokenStep', () => {
  it.each(['pending', 'requires_more', 'pending_authorization', 'authorized', 'captured'])(
    'refuses a link while a session of another provider can still take money (%s) and changes nothing',
    async (status) => {
      const { run, updatePaymentCollections } = runIssue([
        session({ id: 'payses_2', provider_id: 'pp_stripe_stripe', status, data: {} }),
      ]);

      await expect(run).rejects.toMatchObject({
        type: 'conflict',
        code: 'payment_link_conflict',
        message: `The open payment already has a payment session of pp_stripe_stripe (status ${status}) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.`,
      });
      expect(updatePaymentCollections).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['an errored session of another provider', session({ provider_id: 'pp_stripe_stripe', status: 'error' })],
    ['a canceled session of another provider', session({ provider_id: 'pp_stripe_stripe', status: 'canceled' })],
    ['an open PayPal session, which the link replaces or reuses', session()],
  ])('issues the link despite %s', async (_name, leftover) => {
    const { run, updatePaymentCollections } = runIssue([leftover]);

    const { result } = await run;

    expect(result).toMatchObject({ payment_collection_id: 'paycol_1', amount: 40, currency_code: 'eur' });
    expect(updatePaymentCollections.mock.calls).toEqual([
      ['paycol_1', { metadata: { payment_link_token: result.token } }],
    ]);
  });
});
