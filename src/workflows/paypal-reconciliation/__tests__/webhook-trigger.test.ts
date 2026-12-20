import { MedusaError, Modules } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordedReply } from '../../../providers/paypal/__tests__/recorded';
import { mockPayPal } from '../../../providers/paypal/_testing';
import paypalReconcileSession, { config } from '../../../subscribers/paypal-reconcile-session';
import {
  ENV,
  HOURS_AGO,
  NOW,
  EMPTY_SEARCH,
  authorization,
  emptyHistory,
  lockingOf,
  outcomesOf,
  paymentRow,
  paypalOrder,
  searchRoute,
  sessionRow,
  setup,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments, reconcilePayPalSessionsOf } from '../index';

const OLD_HOURS = 100 * 24 + 5;
const OLD = HOURS_AGO(OLD_HOURS).toISOString();
const ORDER_PATH = 'GET /v2/checkout/orders/ORDER1';
const voidedAtPayPal = { body: paypalOrder({ authorizations: [authorization('VOIDED', OLD_HOURS)] }) };
// An old session no hourly window reads: only the webhook or Transaction Search names it
const oldAuthorized = (overrides: Record<string, unknown> = {}) =>
  sessionRow({
    created_at: OLD,
    status: 'authorized',
    payment: paymentRow({ created_at: OLD, data: { authorization_id: 'AUTH1' } }),
    ...withOrder,
    ...overrides,
  });

describe('reconciliation on a webhook Medusa does not book', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('listens to the reconcile event of the provider', () => {
    expect(config.event).toBe('paypal.reconcile-session');
  });

  it('reconciles the named session at once', async () => {
    const world = setup([oldAuthorized()], {});
    const calls = mockPayPal({ [ORDER_PATH]: voidedAtPayPal });

    await reconcilePayPalSessionsOf(world.container, { session_ids: ['payses_1'], paypal_ids: [] }, ENV, NOW);

    expect({ outcomes: outcomesOf(world.logs), calls: calls.map(({ path }) => path) }).toEqual({
      outcomes: ['authorization-lost-at-paypal'],
      calls: ['/v2/checkout/orders/ORDER1', '/v2/checkout/orders/ORDER1'],
    });
  });

  it('finds the session by a PayPal id when the event names no session, such as a refund Medusa made', async () => {
    const world = setup([oldAuthorized()], {});
    mockPayPal({ [ORDER_PATH]: voidedAtPayPal });

    const data = { session_ids: [], paypal_ids: ['REF1', 'AUTH1'] };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- subscribers read only event and container
    await paypalReconcileSession({
      event: { name: 'paypal.reconcile-session', data },
      container: world.container,
    } as never);

    expect(outcomesOf(world.logs)).toEqual(['authorization-lost-at-paypal']);
  });

  it('does nothing for ids no session has', async () => {
    const world = setup([oldAuthorized()], {});
    const calls = mockPayPal({});

    await reconcilePayPalSessionsOf(world.container, { session_ids: ['payses_9'], paypal_ids: ['X1'] }, ENV, NOW);

    expect({ logs: world.logs, calls }).toEqual({ logs: [], calls: [] });
  });

  it('logs a failed session lookup', async () => {
    const world = setup([], {});
    world.registrations['query'] = {
      graph: async () => {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'db down');
      },
    };

    await reconcilePayPalSessionsOf(world.container, { session_ids: ['payses_1'], paypal_ids: [] }, ENV, NOW);

    expect(world.logs).toEqual([
      'error [paypal] reconciliation failed for webhook {"session_ids":["payses_1"],"paypal_ids":[]}: db down',
    ]);
  });

  it('skips a session the hourly run is reconciling right now', async () => {
    const world = setup([oldAuthorized()], {});
    const calls = mockPayPal({ [ORDER_PATH]: voidedAtPayPal });
    const locking = lockingOf();
    world.registrations[Modules.LOCKING] = locking;
    locking.held.add('paypal-reconciliation:payses_1');

    await reconcilePayPalSessionsOf(world.container, { session_ids: ['payses_1'], paypal_ids: [] }, ENV, NOW);

    expect(calls).toEqual([]);
    // a skip names its key and reason, so that an error of the lock is not mistaken for a busy session
    expect(world.logs).toEqual([
      'warn [paypal] lock paypal-reconciliation:payses_1 not acquired: Error: Failed to acquire lock for key "paypal-reconciliation:payses_1"',
    ]);
  });
});

const searchAt = (start: string, end: string) =>
  `GET /v1/reporting/transactions?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=1`;

describe('check of the webhook subscription', () => {
  const MIDNIGHT = new Date('2026-01-10T00:00:00Z');
  const WEBHOOK = 'GET /v1/notifications/webhooks/wh';
  const searches = {
    [searchAt('2026-01-03T00:00:00Z', '2026-01-10T00:00:00Z')]: EMPTY_SEARCH,
    [searchAt('2025-12-26T12:00:00Z', '2026-01-03T00:00:00Z')]: EMPTY_SEARCH,
  };
  const webhookWith = (names: string[]) => ({
    [WEBHOOK]: { body: { id: 'wh', url: 'https://shop.example/hooks', event_types: names.map((name) => ({ name })) } },
  });

  afterEach(() => vi.unstubAllGlobals());

  it('alerts once a day which required events the webhook does not send', async () => {
    const world = setup([], {});
    mockPayPal({
      ...searches,
      ...webhookWith([
        'CHECKOUT.ORDER.APPROVED',
        'PAYMENT.AUTHORIZATION.CREATED',
        'PAYMENT.CAPTURE.COMPLETED',
        'PAYMENT.CAPTURE.PENDING',
        'PAYMENT.CAPTURE.REVERSED',
        'PAYMENT.CAPTURE.DECLINED',
        'PAYMENT.REFUND.PENDING',
        'PAYMENT.REFUND.FAILED',
        'CUSTOMER.DISPUTE.CREATED',
      ]),
    });

    await reconcilePayPalPayments(world.container, ENV, MIDNIGHT);

    expect({ logs: world.logs, events: world.events.map(({ data }) => data) }).toEqual({
      logs: [
        'error [paypal] ALERT webhook-events-missing: the PayPal webhook does not send PAYMENT.AUTHORIZATION.VOIDED, PAYMENT.CAPTURE.REFUNDED; add them to the webhook in the PayPal developer dashboard',
      ],
      events: [
        {
          kind: 'webhook-events-missing',
          reference: '2026-01-10',
          ids: { missing: 'PAYMENT.AUTHORIZATION.VOIDED, PAYMENT.CAPTURE.REFUNDED' },
        },
      ],
    });
  });

  it('accepts a webhook for all events', async () => {
    const world = setup([], {});
    mockPayPal({ ...searches, ...webhookWith(['*']) });

    await reconcilePayPalPayments(world.container, ENV, MIDNIGHT);

    expect(world.logs).toEqual([]);
  });

  it('logs a failed check and goes on with the run', async () => {
    const world = setup([], {});
    const calls = mockPayPal({
      ...searches,
      [WEBHOOK]: recordedReply('order-created', 'get order unknown'),
    });

    await reconcilePayPalPayments(world.container, ENV, MIDNIGHT);

    expect({ logs: world.logs, searched: calls.filter(({ path }) => path.startsWith('/v1/reporting')).length }).toEqual(
      {
        logs: [
          'error [paypal] webhook check failed: PayPal get webhook failed: 404 INVALID_RESOURCE_ID (debug id debug15)',
        ],
        searched: 2,
      },
    );
  });

  it('checks only in the run of midnight UTC', async () => {
    const world = setup([], {});
    const calls = mockPayPal({ [searchRoute()]: EMPTY_SEARCH, ...emptyHistory });

    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect(calls.map(({ path }) => path).filter((path) => path.includes('webhooks'))).toEqual([]);
  });
});
