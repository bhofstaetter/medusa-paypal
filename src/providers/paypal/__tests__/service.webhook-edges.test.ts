import { MedusaError, PaymentActions } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createService, mockPayPal, objectContaining, stringMatching } from '../_testing';
import { recordedEvent, recordedReply } from './recorded';
import { errorBody, VERIFIED } from './unrecordable';

afterEach(() => vi.unstubAllGlobals());

const completed = () => recordedEvent('PAYMENT.CAPTURE.COMPLETED');
const VERIFY = 'POST /v1/notifications/verify-webhook-signature';
const verified = { [VERIFY]: { body: VERIFIED } };
const forged = { [VERIFY]: recordedReply('webhook-events-simulated', 'verify forged signature') };
const headers: Record<string, unknown> = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.paypal.com/cert.pem',
  'paypal-transmission-id': 'tx-1',
  'paypal-transmission-sig': 'sig',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
};

const deliver = (
  event: Record<string, unknown>,
  sent: Record<string, unknown> = headers,
  rawData = JSON.stringify(event),
) => createService().service.getWebhookActionAndData({ data: event, rawData, headers: sent });

describe('signature headers', () => {
  it('fails without verifying when a header is not a string', async () => {
    const calls = mockPayPal(verified);
    const { service } = createService();

    const result = await service.getWebhookActionAndData({
      data: completed(),
      rawData: '{}',
      headers: { ...headers, 'paypal-transmission-sig': 5 },
    });

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(calls).toEqual([]);
  });

  it.each(Object.keys(headers))('fails without verifying when only %s is missing', async (missing) => {
    const calls = mockPayPal(verified);
    const { [missing]: _removed, ...rest } = headers;

    expect(await deliver(completed(), rest)).toEqual({ action: PaymentActions.FAILED });
    expect(calls).toEqual([]);
  });
});

describe('failure reporting', () => {
  it('fails silently on a body that is not JSON', async () => {
    mockPayPal(verified);
    const { service, logged } = createService();

    const result = await service.getWebhookActionAndData({ data: {}, rawData: '{nope', headers });

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(logged).toEqual([]);
  });

  it('logs why the verification request failed when PayPal refuses it', async () => {
    mockPayPal({ [VERIFY]: { status: 400, body: errorBody('VALIDATION_ERROR', 'INVALID_PARAMETER_SYNTAX') } });
    const { service, logged } = createService();

    const result = await service.getWebhookActionAndData({
      data: completed(),
      rawData: JSON.stringify(completed()),
      headers,
    });

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(logged).toEqual([
      '[paypal] Webhook processing failed: PayPal verify webhook signature failed: 400 INVALID_PARAMETER_SYNTAX (debug id debug1); resend the event in PayPal (event "PAYMENT.CAPTURE.COMPLETED" "WH-4")',
    ]);
  });

  it('fails without retry when the credentials are refused', async () => {
    mockPayPal({ [VERIFY]: { status: 401, body: errorBody('AUTHENTICATION_FAILURE') } });

    expect(await deliver(completed())).toEqual({ action: PaymentActions.FAILED });
  });

  it.each([
    [
      'a 500',
      () => ({ status: 500, body: errorBody('INTERNAL_SERVER_ERROR') }),
      '500 INTERNAL_SERVER_ERROR (debug id debug1)',
    ],
    [
      'a 503',
      () => ({ status: 503, body: errorBody('SERVICE_UNAVAILABLE') }),
      '503 SERVICE_UNAVAILABLE (debug id debug1)',
    ],
    [
      'a 429',
      () => ({ status: 429, body: errorBody('RATE_LIMIT_REACHED') }),
      '429 RATE_LIMIT_REACHED (debug id debug1)',
    ],
    [
      'a lost connection',
      () => {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'fetch failed');
      },
      '0 NETWORK_ERROR',
    ],
  ])('throws on %s of the verification so that Medusa retries the event', async (_name, reply, reason) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const calls = mockPayPal({ [VERIFY]: reply });
    const { service, logged, emitted } = createService();

    const result = service
      .getWebhookActionAndData({ data: completed(), rawData: JSON.stringify(completed()), headers })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect({ result: await result, verifications: calls.length, logged, emitted }).toEqual({
      result: objectContaining({ message: `PayPal verify webhook signature failed: ${reason}` }),
      verifications: 3,
      logged: [
        `[paypal] Webhook processing failed: PayPal verify webhook signature failed: ${reason}; Medusa retries the event on its Redis event bus, without Redis or after the last attempt resend the event in PayPal (event "PAYMENT.CAPTURE.COMPLETED" "WH-4")`,
      ],
      emitted: [],
    });
  });
});

describe('rejected signature', () => {
  it('logs the likely wrong webhook id when PayPal does not confirm the signature', async () => {
    mockPayPal(forged);
    const { service, logged } = createService();

    const result = await service.getWebhookActionAndData({
      data: completed(),
      rawData: '{}',
      headers,
    });

    expect(result).toEqual({ action: PaymentActions.FAILED });
    expect(logged).toEqual([
      '[paypal] Webhook rejected: PayPal did not confirm the signature; check that PAYPAL_WEBHOOK_ID is the ID of this webhook in the PayPal app (event "PAYMENT.CAPTURE.COMPLETED" "WH-4")',
    ]);
  });

  it('logs only bounded strings of the untrusted event', async () => {
    mockPayPal(forged);
    const { service, logged } = createService();

    await service.getWebhookActionAndData({ data: { event_type: 'X'.repeat(500), id: 5 }, rawData: '{}', headers });

    expect(logged).toEqual([stringMatching(new RegExp(`\\(event "X{64}"\\)$`))]);
  });

  it('logs the bounded event when signature headers are missing', async () => {
    const calls = mockPayPal(verified);
    const { service, logged } = createService();

    await service.getWebhookActionAndData({
      data: { event_type: 'X'.repeat(500), id: 'WH-1' },
      rawData: '{}',
      headers: {},
    });

    expect(calls).toEqual([]);
    expect(logged).toEqual([
      `[paypal] Webhook dropped: no PayPal signature headers; if PayPal sent it, check that the reverse proxy forwards the paypal-* headers (event "${'X'.repeat(64)}" "WH-1")`,
    ]);
  });
});

// Deliberately malformed: PayPal always sends these fields
const withoutResource = (type: string) => {
  const { resource: _resource, ...event } = recordedEvent(type);
  return event;
};
const malformed = (type: string, change: (event: ReturnType<typeof recordedEvent>) => void) => {
  const event = recordedEvent(type);
  change(event);
  return event;
};

describe('incomplete events', () => {
  it.each([
    ['an approved order without resource', withoutResource('CHECKOUT.ORDER.APPROVED')],
    [
      'an approved order without purchase units',
      malformed('CHECKOUT.ORDER.APPROVED', (event) => delete event.resource['purchase_units']),
    ],
    [
      'an approved order whose purchase unit is empty',
      malformed('CHECKOUT.ORDER.APPROVED', (event) => (event.resource['purchase_units'] = [{}])),
    ],
    [
      'an approved order whose purchase unit has no amount',
      malformed('CHECKOUT.ORDER.APPROVED', (event) => (event.resource['purchase_units'] = [{ custom_id: 'payses_1' }])),
    ],
    ['a capture without resource', withoutResource('PAYMENT.CAPTURE.COMPLETED')],
    ['a capture without amount', malformed('PAYMENT.CAPTURE.COMPLETED', (event) => delete event.resource['amount'])],
    ['an event without type', (({ event_type: _type, ...rest }) => rest)(completed())],
  ])('does not support %s', async (_name, event) => {
    mockPayPal(verified);

    expect(await deliver(event)).toEqual({ action: PaymentActions.NOT_SUPPORTED });
  });

  it('still raises an alert for a manual event without resource', async () => {
    mockPayPal(verified);
    const { service, logged } = createService();
    // Deliberately malformed: PayPal always sends the resource
    const event = withoutResource('PAYMENT.CAPTURE.REVERSED');

    const result = await service.getWebhookActionAndData({ data: event, rawData: JSON.stringify(event), headers });

    expect(result).toEqual({ action: PaymentActions.NOT_SUPPORTED });
    expect(logged).toEqual(['[paypal] ALERT webhook {"event_type":"PAYMENT.CAPTURE.REVERSED"}']);
  });
});
