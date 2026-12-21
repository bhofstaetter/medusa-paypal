import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it } from 'vitest';

import {
  brokenAt,
  recordedOrder,
  recordedReply,
  errorBody,
  mockPayPal,
  order,
} from '../../../providers/paypal/_testing';
import { configRegistrationOf, providerEntryOf } from '../../paypal-checkout/_testing';
import { containerOf } from '../_testing';
import { cancelStuckPaymentLinkPaymentStep } from '../steps/cancel-stuck-payment';
import { issuePaymentLinkTokenStep } from '../steps/issue-token';
import { reusablePaymentLinkSessionStep } from '../steps/reusable-session';
import { loggedLocking } from './logged-locking';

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

const failing = () => Promise.reject(new MedusaError(MedusaError.Types.NOT_ALLOWED, 'payment is captured'));

describe('cancelStuckPaymentLinkPaymentStep', () => {
  it('refuses with the reason when Medusa cannot cancel the payment', async () => {
    const run = cancelWorkflow(containerOf({ [Modules.PAYMENT]: { cancelPayment: failing } })).run({
      input: { payment_id: 'pay_1', canceled: false },
    });

    await expect(run).rejects.toMatchObject({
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
        graph: () =>
          Promise.resolve({
            data: [
              {
                id: COLLECTION,
                status: 'not_paid',
                amount: 25.5,
                currency_code: 'eur',
                metadata: { payment_link_token: 'tok' },
                payment_sessions: sessions,
                order: { id: 'order_1' },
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

  it.each([
    ['CREATED', recordedOrder('CREATED')],
    ['PAYER_ACTION_REQUIRED', recordedOrder('PAYER_ACTION_REQUIRED')],
    ['APPROVED', order('APPROVED')],
  ])('reuses the session while the PayPal order is %s', async (_status, body) => {
    const calls = mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body } });

    await expect(run([session()])).resolves.toStrictEqual({ paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' });
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /v2/checkout/orders/ORDER1']);
  });

  it('passes the disabled funding sources of a reused session', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: recordedOrder('CREATED') } });
    const reused = session({ data: { paypal_order_id: 'ORDER1', intent: 'CAPTURE', disable_funding: ['paylater'] } });

    await expect(run([reused])).resolves.toStrictEqual({
      paypal_order_id: 'ORDER1',
      intent: 'CAPTURE',
      disable_funding: ['paylater'],
    });
  });

  it('refuses when PayPal has already completed the order', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('COMPLETED') } });

    await expect(run([session()])).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_conflict',
      message: 'PayPal has already completed the payment for this link. Please reload the page.',
    });
  });

  it('does not reuse an order that PayPal no longer knows', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': recordedReply('order-created', 'get order unknown') });

    await expect(run([session()])).resolves.toBeNull();
  });

  it('does not reuse an order in another state such as voided', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: order('VOIDED') } });

    await expect(run([session()])).resolves.toBeNull();
  });

  it('does not reuse an order whose status PayPal does not send', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: brokenAt(recordedOrder('CREATED'), ['status']) } });

    await expect(run([session()])).resolves.toBeNull();
  });

  it.each([null, 1])('does not reuse an order whose status PayPal sends as %s', async (status) => {
    const body = brokenAt(recordedOrder('CREATED'), ['status'], status);
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body } }, { specChecked: false });

    await expect(run([session()])).resolves.toBeNull();
  });

  it.each([[[]], ['CREATED'], [1]])('does not reuse an order when PayPal answers with %j', async (body) => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body } }, { specChecked: false });

    await expect(run([session()])).resolves.toBeNull();
  });

  it('fails when PayPal answers the order with null', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: null } }, { specChecked: false });

    await expect(run([session()])).rejects.toThrow('PayPal get order failed: 200 INVALID_RESPONSE_BODY');
  });

  it('does not reuse a session that no longer covers the open amount', async () => {
    mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: recordedOrder('CREATED') } });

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

type Session = ReturnType<typeof session>;

const LOCKED_ONCE = ['acquire paypal:payment-collection:paycol_1', 'release paypal:payment-collection:paycol_1'];

function runIssue(sessions: Session[], openCollectionIds = ['paycol_1']) {
  const stored = { sessions: [...sessions], metadata: new Map<string, unknown>() };
  const { locking, calls } = loggedLocking();
  let reads = 0;
  const query = {
    graph: ({ entity }: { entity: string }) => {
      if (entity === 'payment_collection') {
        return Promise.resolve({ data: [{ cart: null }] });
      }
      const id = openCollectionIds[Math.min(reads, openCollectionIds.length - 1)] ?? '';
      reads += 1;
      const collection = { id, status: 'not_paid', amount: 40, currency_code: 'eur', metadata: null };
      return Promise.resolve({
        data: [{ id: 'order_1', payment_collections: [{ ...collection, payment_sessions: stored.sessions }] }],
      });
    },
  };
  const payment = {
    updatePaymentCollections: (id: string, { metadata }: { metadata: unknown }) =>
      Promise.resolve(void stored.metadata.set(id, metadata)),
    listPaymentSessions: ({ id }: { id: string[] }) =>
      Promise.resolve(stored.sessions.filter((candidate) => id.includes(candidate.id))),
    deletePaymentSession: (id: string) => {
      stored.sessions = stored.sessions.filter((candidate) => candidate.id !== id);
      return Promise.resolve();
    },
  };
  const run = issueWorkflow(
    containerOf({
      [ContainerRegistrationKeys.QUERY]: query,
      [ContainerRegistrationKeys.LOGGER]: { error: () => {}, info: () => {}, warn: () => {} },
      [Modules.PAYMENT]: payment,
      [Modules.LOCKING]: locking,
    }),
  ).run({ input: { order_id: 'order_1' } });
  return { run, stored, lockCalls: () => calls.map(({ call, key }) => `${call} ${key}`) };
}

const foreign = (status: string, id = 'payses_2') => session({ id, provider_id: 'pp_stripe_stripe', status, data: {} });

describe('issuePaymentLinkTokenStep', () => {
  it.each(['pending_authorization', 'authorized', 'captured'])(
    'refuses a link while a session of another provider holds or may hold money (%s) and changes nothing',
    async (status) => {
      const sessions = [foreign('pending', 'payses_3'), foreign(status)];
      const { run, stored, lockCalls } = runIssue(sessions);

      await expect(run).rejects.toMatchObject({
        type: 'conflict',
        code: 'payment_link_conflict',
        message: `The open payment already has a payment session of pp_stripe_stripe (status ${status}) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.`,
      });
      expect(lockCalls()).toEqual(LOCKED_ONCE);
      expect(stored).toEqual({ sessions, metadata: new Map() });
    },
  );

  it('refuses when the open payment changed while it waited for the lock', async () => {
    const { run, stored, lockCalls } = runIssue([], ['paycol_1', 'paycol_2']);

    await expect(run).rejects.toMatchObject({
      type: 'conflict',
      message: 'The open payment of the order changed meanwhile. Try again. Nothing was changed.',
    });
    expect(lockCalls()).toEqual(LOCKED_ONCE);
    expect(stored.metadata).toEqual(new Map());
  });
});
