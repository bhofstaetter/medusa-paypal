import { describe, expect, it } from 'vitest';

import {
  deletedSessionAlertOf,
  orderIdOfEvent,
  reconcileRequestOf,
  webhookAlertLogOf,
  webhookAlertOf,
} from '../lib/webhook';
import type { WebhookEvent } from '../lib/webhook';
import { recordedBody, recordedEvent } from './recorded';

const approval = (): WebhookEvent => recordedEvent('CHECKOUT.ORDER.APPROVED');
const capture = (): WebhookEvent => recordedEvent('PAYMENT.CAPTURE.COMPLETED');
// Deliberately malformed: the event without its resource
const withoutResource = ({ resource: _resource, ...event }: WebhookEvent): WebhookEvent => event;
const captureWith = (resource: Record<string, unknown>): WebhookEvent => ({ ...capture(), resource });
const { supplementary_data: _supplementary, ...captureWithoutSupplementary } =
  recordedEvent('PAYMENT.CAPTURE.COMPLETED').resource;

// A refund event as recorded (REF2 of capture CAP1), with the status and custom_id the case needs
const refundOf = (status: string, customId: string, eventType = 'PAYMENT.CAPTURE.REFUNDED'): WebhookEvent => {
  const event = recordedEvent(eventType);
  return { ...event, resource: { ...event.resource, status, custom_id: customId } };
};

const alertFor = (resource: WebhookEvent['resource']) =>
  deletedSessionAlertOf(
    { ...withoutResource(capture()), id: 'WH1', ...(resource === undefined ? {} : { resource }) },
    'payses_1',
    'ORDER1',
    true,
  );
const { resource: order } = recordedBody<{
  resource: Record<string, unknown> & { purchase_units: Record<string, unknown>[] };
}>('authorize-capture-refund', 'event CHECKOUT.ORDER.APPROVED');
const [unit = {}] = order.purchase_units;
const { amount: unitAmount, ...unitWithoutAmount } = unit;
const AMOUNT = { currency_code: 'EUR', value: '10.50' };

describe('orderIdOfEvent', () => {
  it.each<[string, WebhookEvent, string | undefined]>([
    ['an approval names its own resource', approval(), 'ORDER1'],
    ['an approval without resource', withoutResource(approval()), undefined],
    ['a capture names the order it is related to', capture(), 'ORDER1'],
    ['a capture without resource', withoutResource(capture()), undefined],
    ['a capture without supplementary data', captureWith(captureWithoutSupplementary), undefined],
    [
      'a capture without related ids',
      captureWith({ ...captureWithoutSupplementary, supplementary_data: {} }),
      undefined,
    ],
  ])('%s', (_name, event, orderId) => {
    expect(orderIdOfEvent(event)).toBe(orderId);
  });
});

describe('reconcileRequestOf', () => {
  it.each<[string, WebhookEvent, ReturnType<typeof reconcileRequestOf>]>([
    ['a completed refund Medusa made', refundOf('COMPLETED', 'medusa-refund.refund_1'), undefined],
    [
      'a completed refund made in PayPal',
      refundOf('COMPLETED', 'payses_1'),
      { session_ids: ['payses_1'], paypal_ids: ['REF2', 'CAP1'] },
    ],
    [
      'a pending refund Medusa made',
      refundOf('PENDING', 'medusa-refund.refund_1'),
      { session_ids: [], paypal_ids: ['REF2', 'CAP1'] },
    ],
    [
      'a completed reversal carrying the mark of a Medusa refund',
      refundOf('COMPLETED', 'medusa-refund.refund_1', 'PAYMENT.CAPTURE.REVERSED'),
      { session_ids: [], paypal_ids: ['REF1', 'ID1'] },
    ],
  ])('for %s', (_name, event, request) => {
    expect(reconcileRequestOf(event)).toEqual(request);
  });
});

describe('deletedSessionAlertOf', () => {
  it.each<[string, WebhookEvent['resource'], string, unknown]>([
    ['no resource', undefined, 'WH1', undefined],
    ['a resource without amount and purchase units', {}, 'WH1', undefined],
    // Deliberately malformed orders: no units, a unit without amount
    ['an empty purchase unit list', { ...order, purchase_units: [] }, 'ORDER1', undefined],
    ['a purchase unit without amount', { ...order, purchase_units: [unitWithoutAmount] }, 'ORDER1', undefined],
    ['the amount of the purchase unit', order, 'ORDER1', unitAmount],
    [
      'the amount of the resource before that of the purchase unit',
      { ...order, amount: AMOUNT, purchase_units: [{ ...unit, amount: { currency_code: 'EUR', value: '1.00' } }] },
      'ORDER1',
      AMOUNT,
    ],
  ])('names the money of a deleted session with %s', (_name, resource, resourceId, amount) => {
    expect(alertFor(resource)).toEqual({
      kind: 'money-for-deleted-session',
      reference: 'ORDER1',
      ids: { session_id: 'payses_1', resource_id: resourceId },
      amount,
    });
  });
});

describe('a dispute PayPal opened on a captured order', () => {
  // The real event names the session only in its disputed transaction (recording dispute-hold)
  const dispute = recordedBody<WebhookEvent>('dispute-hold', 'event CUSTOMER.DISPUTE.CREATED');

  it('names the session in the alert and in the log', () => {
    expect([webhookAlertOf(dispute).ids, webhookAlertLogOf(dispute)]).toEqual([
      { resource_id: 'PP-D-1', custom_id: 'payses_1', capture_id: 'CAP1' },
      '[paypal] ALERT webhook {"event_type":"CUSTOMER.DISPUTE.CREATED","resource_id":"PP-D-1","custom_id":"payses_1"}',
    ]);
  });
});
