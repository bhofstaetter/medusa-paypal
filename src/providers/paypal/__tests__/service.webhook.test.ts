import { BigNumber, PaymentActions } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal } from '../_testing';
import { recordedEvent, recordedReply } from './recorded';
import { VERIFIED } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const VERIFY = 'POST /v1/notifications/verify-webhook-signature';
const verified = { [VERIFY]: { body: VERIFIED } };
const forged = { [VERIFY]: recordedReply('webhook-events-simulated', 'verify forged signature') };
const headers = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.paypal.com/cert.pem',
  'paypal-transmission-id': ['tx-1'],
  'paypal-transmission-sig': 'sig',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
};

function payload(
  event: Record<string, unknown>,
  rawData: string | Buffer = JSON.stringify(event),
  extra: Record<string, unknown> = headers,
) {
  return { data: event, rawData, headers: extra };
}

const captureResource = { id: 'CAP1', custom_id: 'payses_1', amount: { currency_code: 'EUR', value: '10.50' } };

describe('getWebhookActionAndData', () => {
  it.each([
    ['PAYMENT.AUTHORIZATION.CREATED', captureResource, PaymentActions.AUTHORIZED],
    ['PAYMENT.CAPTURE.COMPLETED', captureResource, PaymentActions.SUCCESSFUL],
    ['PAYMENT.AUTHORIZATION.VOIDED', captureResource, PaymentActions.CANCELED],
    [
      'CHECKOUT.ORDER.APPROVED',
      { id: 'ORDER1', purchase_units: [{ custom_id: 'payses_1', amount: captureResource.amount }] },
      PaymentActions.AUTHORIZED,
    ],
  ])('maps %s', async (event_type, resource, action) => {
    mockPayPal(verified);
    const { service } = createService();

    const result = await service.getWebhookActionAndData(payload({ event_type, resource }));

    expect(result).toEqual({ action, data: { session_id: 'payses_1', amount: new BigNumber('10.50') } });
  });

  it('sends the raw body verbatim to the verification', async () => {
    const calls = mockPayPal(verified);
    const { service } = createService();
    const raw = '{"event_type":"X",  "resource":{"id":"1"}}';

    await service.getWebhookActionAndData(payload({ event_type: 'X' }, Buffer.from(raw)));

    expect(calls[0]?.body).toContain(`"webhook_event":${raw}}`);
    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({
      auth_algo: 'SHA256withRSA',
      transmission_id: 'tx-1',
      webhook_id: 'WH1',
    });
  });

  it('fails on an invalid JSON body without calling PayPal', async () => {
    const calls = mockPayPal(verified);
    const { service } = createService();

    const result = await service.getWebhookActionAndData(payload({ event_type: 'X' }, '{not json'));

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(calls).toEqual([]);
  });

  it('fails on a bad signature', async () => {
    mockPayPal(forged);
    const { service } = createService();

    expect(await service.getWebhookActionAndData(payload({ event_type: 'PAYMENT.CAPTURE.COMPLETED' }))).toEqual({
      action: PaymentActions.FAILED,
    });
  });

  it('fails without throwing when verification errors', async () => {
    mockPayPal({ [VERIFY]: { status: 500 } });
    const { service } = createService();

    expect(await service.getWebhookActionAndData(payload({ event_type: 'PAYMENT.CAPTURE.COMPLETED' }))).toEqual({
      action: PaymentActions.FAILED,
    });
  });

  it('fails when signature headers are missing', async () => {
    const calls = mockPayPal(verified);
    const { service } = createService();

    const result = await service.getWebhookActionAndData(payload({ event_type: 'X' }, '{}', {}));

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(calls).toEqual([]);
  });

  it('does not support unknown events or events without a session id', async () => {
    mockPayPal(verified);
    const { service } = createService();

    const unknown = await service.getWebhookActionAndData(payload({ event_type: 'BILLING.PLAN.CREATED' }));
    const noSession = await service.getWebhookActionAndData(
      payload({ event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'CAP1', amount: captureResource.amount } }),
    );

    expect([unknown.action, noSession.action]).toEqual([PaymentActions.NOT_SUPPORTED, PaymentActions.NOT_SUPPORTED]);
  });

  // PayPal's sample of each type: resource id, custom_id and amount as sent (dispute samples carry no amount in the log)
  it.each([
    ['PAYMENT.CAPTURE.REVERSED', 'REF1', undefined, { currency_code: 'USD', value: '2.51' }],
    ['PAYMENT.CAPTURE.PENDING', 'CAP3', undefined, { currency_code: 'USD', value: '2.51' }],
    ['PAYMENT.CAPTURE.DECLINED', 'CAP2', 'CUSTOMID-1001', { currency_code: 'USD', value: '185.10' }],
    ['PAYMENT.CAPTURE.DENIED', 'CAP1', undefined, { currency_code: 'AUD', value: '2.51' }],
    ['PAYMENT.REFUND.PENDING', 'REF2', 'RefundCustom-16_03_2023_5_59_58_pm', { currency_code: 'USD', value: '226.00' }],
    ['PAYMENT.REFUND.FAILED', 'REF3', undefined, { total: '79.99', currency: 'USD' }],
    ['RISK.DISPUTE.CREATED', 'PP-000-001-202-018', undefined, undefined],
    ['CUSTOMER.DISPUTE.CREATED', 'PP-000-042-663-135', undefined, undefined],
  ])('raises a structured alert for %s', async (event_type, resource_id, custom_id, amount) => {
    mockPayPal(verified);
    const { service, logged } = createService();

    const result = await service.getWebhookActionAndData(payload(recordedEvent(event_type)));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^\[paypal\] ALERT webhook /);
    expect(JSON.parse(logged[0]?.replace('[paypal] ALERT webhook ', '') ?? '')).toEqual({
      event_type,
      resource_id,
      custom_id,
      amount,
    });
  });

  it('names the currency of a legacy RISK.DISPUTE.CREATED, whose amount says currency instead of currency_code', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    await service.getWebhookActionAndData(payload(recordedEvent('RISK.DISPUTE.CREATED')));

    expect(emitted.map(({ data }) => data)).toEqual([
      {
        kind: 'RISK.DISPUTE.CREATED',
        reference: 'WH-10',
        ids: { resource_id: 'PP-000-001-202-018', custom_id: undefined, capture_id: undefined },
        amount: { currency_code: 'USD', value: '1001' },
      },
    ]);
  });

  it('emits the alert event for an event that needs manual action', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    await service.getWebhookActionAndData(payload(recordedEvent('PAYMENT.REFUND.PENDING')));

    expect(emitted).toEqual([
      {
        name: 'paypal.alert',
        data: {
          kind: 'PAYMENT.REFUND.PENDING',
          reference: 'REF2',
          ids: { resource_id: 'REF2', custom_id: 'RefundCustom-16_03_2023_5_59_58_pm' },
          amount: { currency_code: 'USD', value: '226.00' },
        },
      },
    ]);
  });

  it('keeps two updates of one dispute in documentation form apart by event and names the dispute and payment', async () => {
    mockPayPal(verified);
    const { service, emitted, logged } = createService();
    const update = recordedEvent('CUSTOMER.DISPUTE.UPDATED');

    await service.getWebhookActionAndData(payload({ ...update, id: 'WH-1' }));
    await service.getWebhookActionAndData(payload({ ...update, id: 'WH-2' }));

    expect(emitted.map(({ data }) => data)).toEqual(
      ['WH-1', 'WH-2'].map((reference) => ({
        kind: 'CUSTOMER.DISPUTE.UPDATED',
        reference,
        ids: { resource_id: 'PP-000-042-663-135', custom_id: undefined, capture_id: 'ID6' },
        amount: { currency_code: 'USD', value: '3.00' },
      })),
    );
    expect(JSON.parse(logged[0]?.replace('[paypal] ALERT webhook ', '') ?? '')).toMatchObject({
      resource_id: 'PP-000-042-663-135',
    });
  });

  it('asks for reconciliation of the session at once for a refund made in PayPal, without an alert', async () => {
    mockPayPal(verified);
    const { service, logged, emitted } = createService();
    const refund = {
      id: 'REF1',
      status: 'COMPLETED',
      custom_id: 'payses_1',
      links: [{ rel: 'up', href: 'https://api-m.paypal.com/v2/payments/captures/CAP1', method: 'GET' }],
    };

    const result = await service.getWebhookActionAndData(
      payload({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: refund }),
    );

    expect({ result, logged, emitted }).toEqual({
      result: { action: PaymentActions.NOT_SUPPORTED },
      logged: [],
      emitted: [
        { name: 'paypal.reconcile-session', data: { session_ids: ['payses_1'], paypal_ids: ['REF1', 'CAP1'] } },
      ],
    });
  });

  it('asks for reconciliation of a failed refund in the legacy form, which names its capture as sale_id', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    await service.getWebhookActionAndData(payload(recordedEvent('PAYMENT.REFUND.FAILED')));

    expect(emitted[0]).toEqual({
      name: 'paypal.reconcile-session',
      data: { session_ids: [], paypal_ids: ['REF3', 'ID5'] },
    });
  });

  it('leaves a completed refund Medusa made to Medusa', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();
    const refund = { id: 'REF1', status: 'COMPLETED', custom_id: 'medusa-refund.ref_1' };

    await service.getWebhookActionAndData(payload({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: refund }));

    expect(emitted).toEqual([]);
  });

  it('asks for reconciliation of the session of a void at PayPal by session, authorization and order id', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();
    const voided = {
      id: 'AUTH1',
      status: 'VOIDED',
      custom_id: 'payses_1',
      supplementary_data: { related_ids: { order_id: 'ORDER1' } },
      amount: captureResource.amount,
    };

    const result = await service.getWebhookActionAndData(
      payload({ event_type: 'PAYMENT.AUTHORIZATION.VOIDED', resource: voided }),
    );

    expect({ action: result.action, emitted }).toEqual({
      action: PaymentActions.CANCELED,
      emitted: [
        {
          name: 'paypal.reconcile-session',
          data: { session_ids: ['payses_1'], paypal_ids: ['AUTH1', 'ORDER1'] },
        },
      ],
    });
  });

  it.each(['PAYMENT.CAPTURE.REVERSED', 'PAYMENT.CAPTURE.DECLINED', 'PAYMENT.CAPTURE.DENIED', 'PAYMENT.REFUND.FAILED'])(
    'asks for reconciliation of the session and alerts for %s',
    async (event_type) => {
      mockPayPal(verified);
      const { service, emitted } = createService();

      await service.getWebhookActionAndData(payload(recordedEvent(event_type)));

      expect(emitted.map(({ name }) => name)).toEqual(['paypal.reconcile-session', 'paypal.alert']);
    },
  );

  it('logs when the reconcile event cannot be emitted and still answers', async () => {
    mockPayPal(verified);
    const { service, logged } = createService({ failingEventBus: true });

    const result = await service.getWebhookActionAndData(
      payload({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'REF1', custom_id: 'payses_1' } }),
    );

    expect({ result, logged }).toEqual({
      result: { action: PaymentActions.NOT_SUPPORTED },
      logged: [expect.stringMatching(/^\[paypal\] Reconcile event failed: /)],
    });
  });

  it('references the webhook event id when the resource has none', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    // Deliberately malformed: PayPal always sends the resource
    const { resource: _resource, ...withoutResource } = recordedEvent('PAYMENT.CAPTURE.REVERSED');
    await service.getWebhookActionAndData(payload(withoutResource));

    expect(emitted).toEqual([
      {
        name: 'paypal.alert',
        data: { kind: 'PAYMENT.CAPTURE.REVERSED', reference: 'WH-2', ids: {}, amount: undefined },
      },
    ]);
  });

  it('emits an alert without a resource and event id with an empty reference', async () => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    // Deliberately malformed: PayPal always sends the resource and the event id
    const { resource: _resource, id: _id, ...bare } = recordedEvent('PAYMENT.CAPTURE.REVERSED');
    await service.getWebhookActionAndData(payload(bare));

    expect(emitted).toEqual([
      {
        name: 'paypal.alert',
        data: { kind: 'PAYMENT.CAPTURE.REVERSED', reference: '', ids: {}, amount: undefined },
      },
    ]);
  });

  it.each([
    ['a handled event', 'PAYMENT.CAPTURE.COMPLETED'],
    ['an unknown event', 'BILLING.PLAN.CREATED'],
  ])('emits no alert for %s', async (_name, event_type) => {
    mockPayPal(verified);
    const { service, emitted } = createService();

    await service.getWebhookActionAndData(payload({ event_type, resource: captureResource }));

    expect(emitted).toEqual([]);
  });

  it('emits no alert for a webhook with a bad signature', async () => {
    mockPayPal(forged);
    const { service, emitted } = createService();

    await service.getWebhookActionAndData(payload(recordedEvent('RISK.DISPUTE.CREATED')));

    expect(emitted).toEqual([]);
  });

  it('still answers NOT_SUPPORTED and logs the alert when the event bus fails', async () => {
    mockPayPal(verified);
    const { service, logged } = createService({ failingEventBus: true });

    const result = await service.getWebhookActionAndData(payload(recordedEvent('RISK.DISPUTE.CREATED')));

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual([
      expect.stringMatching(/^\[paypal\] ALERT webhook /),
      '[paypal] Alert event failed: event bus down',
    ]);
  });
});
