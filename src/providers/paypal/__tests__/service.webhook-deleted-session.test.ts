import { PaymentActions } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorizationAged, capturedPayments, createService, mockPayPal, order, sessionData } from '../_testing';
import { recordedBody, recordedEvent } from './recorded';
import { errorBody, VERIFIED } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const VERIFY = 'POST /v1/notifications/verify-webhook-signature';
const ORDER = 'GET /v2/checkout/orders/ORDER1';
const routesOf = (reply: { status?: number; body?: unknown }) => ({
  [VERIFY]: { body: VERIFIED },
  [ORDER]: reply,
});
const headers = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.paypal.com/cert.pem',
  'paypal-transmission-id': 'tx-1',
  'paypal-transmission-sig': 'sig',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
};
const amount = { currency_code: 'EUR', value: '10.50' };
// An order's amount as PayPal sends it, with the empty breakdown
const orderAmount = { ...amount, breakdown: {} };
// The recorded events of the recorded order, with the session they name changed to the one a test deletes
type Approved = { resource: { purchase_units: { custom_id: string }[] } };
const approvedOf = (sessionId: string) => {
  const event = recordedBody<Approved>('authorize-capture-refund', 'event CHECKOUT.ORDER.APPROVED');
  for (const unit of event.resource.purchase_units) {
    unit.custom_id = sessionId;
  }
  return event;
};
const withSession = (type: string, sessionId: string) => {
  const event = recordedEvent(type);
  event.resource['custom_id'] = sessionId;
  return event;
};
const authorizedOf = (sessionId: string) => withSession('PAYMENT.AUTHORIZATION.CREATED', sessionId);
const capturedOf = (sessionId: string) => withSession('PAYMENT.CAPTURE.COMPLETED', sessionId);
const deliver = (service: ReturnType<typeof createService>['service'], event: Record<string, unknown>) =>
  service.getWebhookActionAndData({ data: event, rawData: JSON.stringify(event), headers });

const ignored = (event: string) => `[paypal] Webhook ${event} ignored: payment session payses_1 was deleted`;

describe('webhook for a deleted payment session', () => {
  it('ignores an approval without money, logs it readably and reports it for the feed by its PayPal order', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, logged, emitted } = createService();
    await service.deletePayment({ data: sessionData() });

    const result = await deliver(service, approvedOf('payses_1'));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([ignored('CHECKOUT.ORDER.APPROVED')]);
    expect(emitted).toEqual([
      {
        name: 'paypal.alert',
        data: {
          kind: 'approval-for-deleted-session',
          reference: 'ORDER1',
          ids: { session_id: 'payses_1', resource_id: 'ORDER1' },
          amount: orderAmount,
        },
      },
    ]);
  });

  it('keeps the oldest deleted session when a payment without session id is deleted at the limit of 1000', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, logged } = createService();
    await Promise.all(
      Array.from({ length: 1000 }, (_, index) =>
        service.deletePayment({ data: { session_id: `payses_${index + 1}` } }),
      ),
    );
    await service.deletePayment({ data: {} });

    await deliver(service, approvedOf('payses_1'));

    expect(logged).toEqual([ignored('CHECKOUT.ORDER.APPROVED')]);
  });

  it('stays silent about an approval without money for a declined session', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, logged, emitted } = createService();
    await service.deletePayment({ data: sessionData({ status: 'DECLINED' }) });

    const result = await deliver(service, approvedOf('payses_1'));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([
      '[paypal] Webhook CHECKOUT.ORDER.APPROVED ignored: payment session payses_1 was declined and deleted',
    ]);
    expect(emitted).toEqual([]);
  });

  it('still reports an approval without money for a session that was not declined', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, emitted } = createService();
    await service.deletePayment({ data: sessionData({ status: 'APPROVED' }) });

    await deliver(service, approvedOf('payses_1'));

    expect(emitted).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ kind: 'approval-for-deleted-session' }) }),
    ]);
  });

  it('ignores a late authorization event when the authorization was voided', async () => {
    mockPayPal(routesOf({ body: order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 0, 'VOIDED')] }) }));
    const { service, logged, emitted } = createService();
    await service.deletePayment({ data: sessionData() });

    const result = await deliver(service, authorizedOf('payses_1'));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([ignored('PAYMENT.AUTHORIZATION.CREATED')]);
    expect(emitted).toEqual([]);
  });

  it.each([
    ['a capture', capturedOf, order('COMPLETED', capturedPayments)],
    ['an open authorization', authorizedOf, order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 0)] })],
    [
      'an authorization pending review',
      authorizedOf,
      order('COMPLETED', { authorizations: [authorizationAged('AUTH1', 0, 'PENDING')] }),
    ],
  ])('raises the mail alert when PayPal holds %s', async (_name, eventOf, held) => {
    const { service, logged, emitted } = createService();
    mockPayPal(routesOf({ body: order('APPROVED') }));
    await service.deletePayment({ data: sessionData({ status: 'DECLINED' }) });
    mockPayPal(routesOf({ body: held }));

    const result = await deliver(service, eventOf('payses_1'));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([expect.stringMatching(/^\[paypal\] ALERT deleted-session .*"payses_1"/)]);
    expect(emitted).toEqual([
      {
        name: 'paypal.alert',
        data: {
          kind: 'money-for-deleted-session',
          reference: 'ORDER1',
          ids: { session_id: 'payses_1', resource_id: expect.any(String) },
          amount,
        },
      },
    ]);
  });

  it('raises the alert when PayPal cannot say whether it holds money', async () => {
    const { service, logged, emitted } = createService();
    mockPayPal(routesOf({ body: order('APPROVED') }));
    await service.deletePayment({ data: sessionData({ status: 'DECLINED' }) });
    mockPayPal(routesOf({ status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }));

    await deliver(service, capturedOf('payses_1'));

    expect(logged).toEqual([expect.stringMatching(/^\[paypal\] ALERT deleted-session /)]);
    expect(emitted).toHaveLength(1);
  });

  it('keeps processing events of sessions that were not deleted', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, logged } = createService();
    await service.deletePayment({ data: sessionData({ session_id: 'payses_other' }) });

    const result = await deliver(service, approvedOf('payses_1'));

    expect(result.action).toBe(PaymentActions.AUTHORIZED);
    expect(logged).toEqual([]);
  });

  it('looks the session up in Medusa once, only for events it does not remember as deleted', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, sessionLookups } = createService();
    await service.deletePayment({ data: sessionData({ session_id: 'payses_deleted' }) });

    await deliver(service, approvedOf('payses_deleted'));
    const result = await deliver(service, approvedOf('payses_1'));

    expect(result.action).toBe(PaymentActions.AUTHORIZED);
    expect(sessionLookups).toEqual([[{ id: 'payses_1' }, { select: ['id'] }]]);
  });

  it('passes the event on as before when Medusa cannot say whether the session exists', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service, logged, emitted } = createService({ failingSessionLookup: true });

    const result = await deliver(service, approvedOf('payses_1'));

    expect(result.action).toBe(PaymentActions.AUTHORIZED);
    expect([logged, emitted]).toEqual([[], []]);
  });

  describe('deleted by another backend process or before a restart', () => {
    it('raises the mail alert when PayPal holds money, reading the order named by the capture', async () => {
      const calls = mockPayPal(routesOf({ body: order('COMPLETED', capturedPayments) }));
      const { service, logged, emitted } = createService({ missingSessions: ['payses_1'] });

      const result = await deliver(service, capturedOf('payses_1'));

      expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([VERIFY, ORDER]);
      expect(logged).toEqual([expect.stringMatching(/^\[paypal\] ALERT deleted-session .*"payses_1"/)]);
      expect(emitted).toEqual([
        {
          name: 'paypal.alert',
          data: {
            kind: 'money-for-deleted-session',
            reference: 'ORDER1',
            ids: { session_id: 'payses_1', resource_id: 'CAP1' },
            amount,
          },
        },
      ]);
    });

    it('reports an approval without money for the feed by the approved order', async () => {
      mockPayPal(routesOf({ body: order('APPROVED') }));
      const { service, logged, emitted } = createService({ missingSessions: ['payses_1'] });

      const result = await deliver(service, approvedOf('payses_1'));

      expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
      expect(logged).toEqual([ignored('CHECKOUT.ORDER.APPROVED')]);
      expect(emitted).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ kind: 'approval-for-deleted-session' }) }),
      ]);
    });

    it('ignores an event that names no PayPal order, without asking PayPal', async () => {
      const calls = mockPayPal(routesOf({ body: order('APPROVED') }));
      const { service, logged, emitted } = createService({ missingSessions: ['payses_1'] });
      // PayPal's authorization events name the order in supplementary_data; the code must cope with events that do not
      const event = authorizedOf('payses_1');
      delete event.resource['supplementary_data'];

      const result = await deliver(service, event);

      expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([VERIFY]);
      expect([logged, emitted]).toEqual([[ignored('PAYMENT.AUTHORIZATION.CREATED')], []]);
    });
  });

  it('remembers only the last 1000 deleted sessions', async () => {
    mockPayPal(routesOf({ body: order('APPROVED') }));
    const { service } = createService();
    await Promise.all(
      Array.from({ length: 1001 }, (_, index) => service.deletePayment({ data: { session_id: `payses_${index}` } })),
    );

    const forgotten = await deliver(service, approvedOf('payses_0'));
    const remembered = await deliver(service, approvedOf('payses_1'));

    expect([forgotten.action, remembered.action]).toEqual([PaymentActions.AUTHORIZED, PaymentActions.NOT_SUPPORTED]);
  });
});
