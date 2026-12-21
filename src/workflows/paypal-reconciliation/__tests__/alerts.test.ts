import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordedSearchPage, transactionOf as recordedTransactionOf } from '../../../providers/paypal/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  capture,
  paymentRow,
  paypalOrder,
  refund,
  sessionRow,
  setup,
  withCanceledOrder,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

const ALERT_EVENT = 'paypal.alert';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function withTransactions(fetchStub: Fetch, transactions: object[]): Fetch {
  return async (url, init) =>
    url.includes('/v1/reporting/transactions')
      ? new Response(JSON.stringify(recordedSearchPage(transactions.map((transaction_info) => ({ transaction_info })))))
      : fetchStub(url, init);
}

const transactionOf = (code: string, status: string, overrides: object = {}) => ({
  ...recordedTransactionOf(code, status),
  transaction_id: 'TX1',
  transaction_initiation_date: HOURS_AGO(3).toISOString(),
  transaction_amount: { currency_code: 'EUR', value: '10.50' },
  custom_field: 'payses_unknown',
  ...overrides,
});

describe('paypal.alert events of the reconciliation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('names the voided authorization in the alert about an authorization lost at PayPal', async () => {
    const order = paypalOrder({ authorizations: [authorization('VOIDED')] });
    const { container, events, fetchStub } = setup([sessionRow({ payment: paymentRow(), ...withOrder })], {
      ORDER1: order,
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events).toMatchObject([
      { data: { kind: 'authorization-lost-at-paypal', ids: { authorization_id: authorization('VOIDED').id } } },
    ]);
  });

  it('emits a capture without an order with its references and amount', async () => {
    const order = paypalOrder({ captures: [capture('COMPLETED', '10.50', 5)] });
    const { container, events, fetchStub } = setup([sessionRow()], { ORDER1: order });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events).toEqual([
      {
        name: ALERT_EVENT,
        data: {
          kind: 'capture-without-order',
          reference: 'payses_1',
          ids: {
            session_id: 'payses_1',
            paypal_order_id: 'ORDER1',
            authorization_id: null,
            capture_id: 'CAP1',
            payment_id: null,
            order_id: null,
          },
          amount: { currency_code: 'EUR', value: '10.50' },
        },
      },
    ]);
  });

  it('emits a voided orphaned authorization and an uncaptured authorization', async () => {
    const orphan = sessionRow();
    const uncaptured = sessionRow({
      id: 'payses_2',
      data: { paypal_order_id: 'ORDER2' },
      payment: paymentRow({ created_at: HOURS_AGO(60).toISOString() }),
      ...withOrder,
    });
    const { container, events, fetchStub } = setup([orphan, uncaptured], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED')] }),
      ORDER2: { ...paypalOrder({ authorizations: [authorization('CREATED', 60)] }), id: 'ORDER2' },
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    const alertsInAnyOrder = events.map(({ data }) => data);
    const authorizationIds: unknown = expect.objectContaining({ authorization_id: 'AUTH1' });
    const paymentIds: unknown = expect.objectContaining({ payment_id: 'pay_1', order_id: 'order_1' });
    expect(alertsInAnyOrder).toHaveLength(2);
    expect(alertsInAnyOrder).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'authorization-without-order',
          reference: 'payses_1',
          ids: authorizationIds,
        }),
        expect.objectContaining({
          kind: 'authorization-uncaptured',
          reference: 'payses_2',
          ids: paymentIds,
        }),
      ]),
    );
  });

  it('emits no voided orphaned authorization when the Medusa payment cannot be canceled', async () => {
    const { container, events, fetchStub } = setup(
      [sessionRow({ payment: paymentRow() })],
      { ORDER1: paypalOrder({ authorizations: [authorization('CREATED')] }) },
      () => Promise.reject(new Error('void failed')),
    );
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events).toEqual([]);
  });

  it('still emits the voided orphaned authorization when the void response is lost but PayPal shows it voided', async () => {
    const { container, events, fetchStub } = setup([sessionRow()], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED')] }),
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/void')) {
        return new Response(JSON.stringify({ name: 'UNPROCESSABLE_ENTITY' }), { status: 422 });
      }
      return url.endsWith('/v2/payments/authorizations/AUTH1')
        ? new Response(JSON.stringify({ id: 'AUTH1', status: 'VOIDED' }))
        : fetchStub(url, init);
    });

    await reconcilePayPalPayments(container, ENV);

    expect(events.map(({ data }) => data)).toMatchObject([{ kind: 'authorization-without-order' }]);
  });

  it('emits no voided orphaned authorization when voiding at PayPal fails', async () => {
    const { container, events, fetchStub } = setup([sessionRow()], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED')] }),
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      url.endsWith('/void') ? new Response('{}', { status: 422 }) : fetchStub(url, init),
    );

    await reconcilePayPalPayments(container, ENV);

    expect(events).toEqual([]);
  });

  it.for<
    [
      string,
      string,
      Parameters<typeof sessionRow>[0],
      NonNullable<NonNullable<Parameters<typeof paypalOrder>[0]>['refunds']>,
      string,
    ]
  >([
    [
      'refund-missing-at-paypal',
      'the Medusa refund PayPal failed',
      withOrder,
      [{ id: 'REF1', status: 'FAILED', amount: { currency_code: 'EUR', value: '300.00' } }],
      '300.00',
    ],
    [
      'canceled-order-not-refunded',
      'the capture PayPal has not refunded',
      withCanceledOrder,
      [{ id: 'REF1', status: 'COMPLETED', amount: { currency_code: 'EUR', value: '300.00' } }],
      '700.00',
    ],
  ])('emits %s with %s as amount', async ([kind, _amount, order, refunds, open]) => {
    const payment = paymentRow({ captured_at: HOURS_AGO(4).toISOString(), refunds: [{ amount: 300 }] });
    const { container, events, fetchStub } = setup([sessionRow({ payment, ...order })], {
      ORDER1: paypalOrder({ captures: [capture('PARTIALLY_REFUNDED', '1000.00')], refunds }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events.map(({ data }) => data)).toMatchObject([{ kind, amount: { currency_code: 'EUR', value: open } }]);
  });

  it('emits an uncaptured authorization of a payment link as its own kind', async () => {
    const row = sessionRow({
      payment: paymentRow({ created_at: HOURS_AGO(60).toISOString() }),
      payment_collection: { metadata: { payment_link_token: 'token' }, order: { id: 'order_1' } },
    });
    const { container, events, fetchStub } = setup([row], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED', 60)] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events.map(({ data }) => data)).toMatchObject([{ kind: 'authorization-uncaptured-payment-link' }]);
  });

  it('emits a capture after cancel with the amount PayPal still holds', async () => {
    const payment = paymentRow({ canceled_at: HOURS_AGO(4).toISOString() });
    const { container, events, fetchStub } = setup([sessionRow({ payment, ...withOrder })], {
      ORDER1: paypalOrder({
        captures: [capture('PARTIALLY_REFUNDED', '1000.00')],
        refunds: [refund('300.00')],
      }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events.map(({ data }) => data)).toContainEqual(
      expect.objectContaining({ kind: 'capture-after-cancel', amount: { currency_code: 'EUR', value: '700.00' } }),
    );
  });

  it('emits nothing when PayPal and Medusa agree', async () => {
    const { container, events, fetchStub } = setup([sessionRow({ payment: paymentRow(), ...withOrder })], {
      ORDER1: paypalOrder({ authorizations: [authorization('CREATED')] }),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(events).toEqual([]);
  });

  it('keeps reconciling when the event bus fails', async () => {
    const order = paypalOrder({ captures: [capture('COMPLETED', '10.50', 5)] });
    const { container, logs, fetchStub } = setup(
      [sessionRow(), sessionRow({ id: 'payses_2', data: { paypal_order_id: 'ORDER2' } })],
      { ORDER1: order, ORDER2: { ...order, id: 'ORDER2' } },
      undefined,
      new Error('bus down'),
    );
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((entry) => entry.includes('could not emit alert'))).toEqual([
      'error [paypal] could not emit alert capture-without-order payses_1: bus down',
      'error [paypal] could not emit alert capture-without-order payses_2: bus down',
    ]);
  });

  it('logs an event bus failure that is no Error as unknown', async () => {
    const order = paypalOrder({ captures: [capture('COMPLETED', '10.50', 5)] });
    const { container, logs, fetchStub } = setup([sessionRow()], { ORDER1: order }, undefined, 'bus down');
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect(logs.filter((entry) => entry.includes('could not emit alert'))).toEqual([
      'error [paypal] could not emit alert capture-without-order payses_1: unknown',
    ]);
  });

  it('emits Transaction Search captures of unknown sessions by session id, as the reconciliation of a session names them, authorizations by transaction id', async () => {
    const { container, events, fetchStub } = setup([], {});
    const pendingCaptureWithoutReference = transactionOf('T0006', 'P', {
      transaction_id: 'TXP',
      custom_field: 'payses_pending',
      paypal_reference_id: undefined,
    });
    const transactions = [
      transactionOf('T0006', 'S', { paypal_reference_id: 'ORDER9' }),
      pendingCaptureWithoutReference,
      transactionOf('T1300', 'S', { transaction_id: 'TXAUTH', custom_field: 'payses_other' }),
    ];
    const stub: Fetch = async (url, init) =>
      url.endsWith('/v2/payments/authorizations/TXAUTH')
        ? new Response(JSON.stringify({ status: 'CREATED' }))
        : withTransactions(fetchStub, transactions)(url, init);
    vi.stubGlobal('fetch', stub);

    await reconcilePayPalPayments(container, ENV);

    expect(events.map(({ data }) => data)).toEqual([
      {
        kind: 'capture-without-session',
        reference: 'payses_unknown',
        ids: { transaction_id: 'TX1', paypal_reference_id: 'ORDER9', custom_field: 'payses_unknown' },
        amount: { currency_code: 'EUR', value: '10.50' },
      },
      {
        kind: 'capture-without-session',
        reference: 'payses_pending',
        ids: { transaction_id: 'TXP', paypal_reference_id: undefined, custom_field: 'payses_pending' },
        amount: { currency_code: 'EUR', value: '10.50' },
      },
      {
        kind: 'authorization-without-session',
        reference: 'TXAUTH',
        ids: { transaction_id: 'TXAUTH', custom_field: 'payses_other' },
        amount: { currency_code: 'EUR', value: '10.50' },
      },
    ]);
  });
});
