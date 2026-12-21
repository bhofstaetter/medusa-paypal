import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { WorkflowResponse, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { describe, expect, it, vi } from 'vitest';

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
import { cancelPaymentLinkCollectionStep } from '../steps/cancel-link-collection';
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

const runCancel = (canceled: boolean, cancelPayment: (id: string) => Promise<void>) =>
  cancelWorkflow(containerOf({ [Modules.PAYMENT]: { cancelPayment } })).run({
    input: { payment_id: 'pay_1', canceled },
  });

const failing = () => Promise.reject(new MedusaError(MedusaError.Types.NOT_ALLOWED, 'payment is captured'));

const cancelCollectionWorkflow = createWorkflow(
  'cancel-collection',
  (input: { payment_collection_id: string }) => new WorkflowResponse(cancelPaymentLinkCollectionStep(input)),
);

describe('cancelPaymentLinkCollectionStep', () => {
  it('sets the status of the collection to canceled', async () => {
    const updatePaymentCollections = vi.fn<(id: string, data: object) => Promise<void>>(async () => {});
    await cancelCollectionWorkflow(containerOf({ [Modules.PAYMENT]: { updatePaymentCollections } })).run({
      input: { payment_collection_id: 'paycol_1' },
    });

    expect(updatePaymentCollections.mock.calls).toEqual([['paycol_1', { status: 'canceled' }]]);
  });
});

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

    await expect(run([session()])).rejects.toThrow('INVALID_RESPONSE_BODY');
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

type Session = Record<string, unknown>;

const collectionOf = (id: string) => ({ id, status: 'not_paid', amount: 40, currency_code: 'eur', metadata: null });

function runIssue(sessions: Session[], { failingDelete = false, openCollectionIds = ['paycol_1'] } = {}) {
  const events: string[] = [];
  const updatePaymentCollections = vi.fn<(id: string, data: unknown) => Promise<void>>(() => {
    events.push('write token');
    return Promise.resolve();
  });
  let reads = 0;
  const query = {
    graph: ({ entity }: { entity: string }) => {
      if (entity === 'payment_collection') {
        return Promise.resolve({ data: [{ cart: null }] });
      }
      const id = openCollectionIds[Math.min(reads, openCollectionIds.length - 1)] ?? '';
      reads += 1;
      return Promise.resolve({
        data: [{ id: 'order_1', payment_collections: [{ ...collectionOf(id), payment_sessions: sessions }] }],
      });
    },
  };
  const payment = {
    updatePaymentCollections,
    listPaymentSessions: ({ id }: { id: string[] }) =>
      Promise.resolve(
        sessions
          .filter((candidate) => id.includes(String(candidate['id'])))
          .map((candidate) => Object.assign({}, candidate, { payment_collection: { id: 'paycol_1' } })),
      ),
    deletePaymentSession: (id: string) => {
      if (failingDelete) {
        return Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'provider down'));
      }
      events.push(`delete ${id}`);
      return Promise.resolve();
    },
    createPaymentSession: async () => {},
  };
  const locking = {
    acquire: (key: string) => Promise.resolve(void events.push(`lock ${key}`)),
    release: (key: string) => Promise.resolve(!!events.push(`unlock ${key}`)),
  };
  const logger = { error: () => {}, info: () => {}, warn: () => {} };
  const run = issueWorkflow(
    containerOf({
      [ContainerRegistrationKeys.QUERY]: query,
      [ContainerRegistrationKeys.LOGGER]: logger,
      [Modules.PAYMENT]: payment,
      [Modules.LOCKING]: locking,
    }),
  ).run({ input: { order_id: 'order_1' } });
  return { run, events, updatePaymentCollections };
}

const foreign = (status: string, id = 'payses_2') => session({ id, provider_id: 'pp_stripe_stripe', status, data: {} });

describe('issuePaymentLinkTokenStep', () => {
  it.each(['pending_authorization', 'authorized', 'captured'])(
    'refuses a link while a session of another provider holds or may hold money (%s) and changes nothing',
    async (status) => {
      const { run, events } = runIssue([foreign('pending', 'payses_3'), foreign(status)]);

      await expect(run).rejects.toMatchObject({
        type: 'conflict',
        code: 'payment_link_conflict',
        message: `The open payment already has a payment session of pp_stripe_stripe (status ${status}) that can still take money; a payment link could make the buyer pay twice. Let that payment finish or fail first. Nothing was changed.`,
      });
      expect(events).toEqual(['lock paypal:payment-collection:paycol_1', 'unlock paypal:payment-collection:paycol_1']);
    },
  );

  it('deletes sessions of other providers that hold no money yet, under the completion lock, before it issues the link', async () => {
    const { run, events } = runIssue([
      foreign('pending'),
      foreign('requires_more', 'payses_3'),
      session({ id: 'payses_1' }),
    ]);

    const { result } = await run;

    expect(result).toMatchObject({ payment_collection_id: 'paycol_1', amount: 40, currency_code: 'eur' });
    expect(events).toEqual([
      'lock paypal:payment-collection:paycol_1',
      'delete payses_2',
      'delete payses_3',
      'write token',
      'unlock paypal:payment-collection:paycol_1',
    ]);
  });

  it('issues no link when the other provider cannot delete its session', async () => {
    const { run, events } = runIssue([foreign('pending')], { failingDelete: true });

    await expect(run).rejects.toMatchObject({
      type: 'conflict',
      code: 'payment_link_conflict',
      message:
        'The open payment session of pp_stripe_stripe could not be canceled at that provider, so no payment link was created. Try again later. Nothing was changed.',
    });
    expect(events).toEqual(['lock paypal:payment-collection:paycol_1', 'unlock paypal:payment-collection:paycol_1']);
  });

  it('refuses when the open payment changed while it waited for the lock', async () => {
    const { run, events } = runIssue([], { openCollectionIds: ['paycol_1', 'paycol_2'] });

    await expect(run).rejects.toMatchObject({
      type: 'conflict',
      message: 'The open payment of the order changed meanwhile. Try again. Nothing was changed.',
    });
    expect(events).toEqual(['lock paypal:payment-collection:paycol_1', 'unlock paypal:payment-collection:paycol_1']);
  });

  it.each([
    ['an errored session of another provider', foreign('error')],
    ['a canceled session of another provider', foreign('canceled')],
    ['an open PayPal session, which the link replaces or reuses', session()],
  ])('issues the link despite %s without deleting it', async (_name, leftover) => {
    const { run, events, updatePaymentCollections } = runIssue([leftover]);

    const { result } = await run;

    expect(events).toEqual([
      'lock paypal:payment-collection:paycol_1',
      'write token',
      'unlock paypal:payment-collection:paycol_1',
    ]);
    expect(updatePaymentCollections.mock.calls).toEqual([
      ['paycol_1', { metadata: { payment_link_token: result.token } }],
    ]);
  });
});
