import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  capturedOrderRoute,
  createService,
  mockPayPal,
  payPalRefund,
  sessionData,
  stringContaining,
  stringMatching,
} from '../_testing';
import { recordedBody } from './recorded';
import { refund, refundRoute, captured } from './refund-lock-setup';
import { sentField } from './sent';

afterEach(() => vi.unstubAllGlobals());

describe('refundPayment while PayPal holds refunds Medusa has not booked', () => {
  it('does not take the money PayPal holds for a dispute for a refund Medusa has not booked', async () => {
    const disputeHoldAsPendingRefund = recordedBody('dispute-hold', 'get order after dispute');
    const calls = mockPayPal({
      'GET /v2/checkout/orders/ORDER1': { body: disputeHoldAsPendingRefund },
      ...refundRoute,
    });

    await refund(sessionData({ capture_id: 'CAP1', currency_code: 'GBP', amount: '50.00' }));

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v2/checkout/orders/ORDER1',
      'POST /v2/payments/captures/CAP1/refund',
    ]);
  });

  it.each(['COMPLETED', 'PENDING'])(
    'refuses a new refund while PayPal holds a %s refund Medusa has not booked',
    async (status) => {
      const calls = mockPayPal({ ...capturedOrderRoute(payPalRefund({ id: 'REF9', status })), ...refundRoute });

      await expect(refund()).rejects.toMatchObject({
        type: MedusaError.Types.NOT_ALLOWED,
        message: stringContaining('paypal-refund:REF9'),
      });
      expect(calls.map((call) => call.method)).toEqual(['GET']);
    },
  );

  it.each([
    ['a booked refund', payPalRefund({ id: 'REF9' }), ['REF9']],
    ['a FAILED refund', payPalRefund({ id: 'REF9', status: 'FAILED' }), []],
    ['a CANCELLED refund', payPalRefund({ id: 'REF9', status: 'CANCELLED' }), []],
  ])('refunds when PayPal holds only %s', async (_name, held, booked) => {
    const calls = mockPayPal({ ...capturedOrderRoute(held), ...refundRoute });

    const result = await refund(sessionData({ capture_id: 'CAP1', paypal_refund_ids: booked }));

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET', 'POST'],
      ids: [...booked, 'REF1'],
    });
  });

  it('takes the PayPal refund of the same Medusa refund instead of refunding again', async () => {
    const own = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_1' });
    const calls = mockPayPal({ ...capturedOrderRoute(own), ...refundRoute });

    const result = await refund();

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET'],
      ids: ['REF9'],
    });
  });

  const HASHED = /^medusa-refund\.[0-9a-f]{64}$/;

  it.each([
    ['a character PayPal does not echo', 'refund:1', HASHED],
    ['as many characters as PayPal accepts', 'k'.repeat(113), `medusa-refund.${'k'.repeat(113)}`],
    ['one character more than PayPal accepts', 'k'.repeat(114), HASHED],
  ])('marks a refund whose key has %s', async (_name, key, expected) => {
    const calls = mockPayPal({ ...capturedOrderRoute(), ...refundRoute });

    await createService().service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: key } });

    const customId = z.string().parse(
      sentField(
        calls.find((call) => call.method === 'POST'),
        'custom_id',
      ),
    );
    expect(customId).toMatch(expected);
  });

  it('takes its own PayPal refund that Medusa already lists instead of refunding again', async () => {
    const own = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_1' });
    const calls = mockPayPal({ ...capturedOrderRoute(own), ...refundRoute });

    const result = await refund(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF9'] }));

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET'],
      ids: ['REF9'],
    });
  });

  it('recognises its own refund under the hashed marker', async () => {
    const key = 'refund:1';
    const first = mockPayPal({ ...capturedOrderRoute(), ...refundRoute });
    await createService().service.refundPayment({ amount: 3, data: captured, context: { idempotency_key: key } });
    const customId = z.string().parse(
      sentField(
        first.find((call) => call.method === 'POST'),
        'custom_id',
      ),
    );
    vi.unstubAllGlobals();
    const calls = mockPayPal({
      ...capturedOrderRoute(payPalRefund({ id: 'REF9', custom_id: customId })),
      ...refundRoute,
    });

    const result = await createService().service.refundPayment({
      amount: 3,
      data: captured,
      context: { idempotency_key: key },
    });

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET'],
      ids: ['REF9'],
    });
  });

  it('asks to retry while a refund of another Medusa refund is unbooked', async () => {
    const other = payPalRefund({ id: 'REF9', custom_id: `medusa-refund.${'ab'.repeat(32)}` });
    const calls = mockPayPal({ ...capturedOrderRoute(other), ...refundRoute });

    await expect(refund()).rejects.toMatchObject({
      message: stringMatching(/REF9 of another Medusa refund.*retry shortly.*paypal-refund:REF9/),
    });
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it('names the refund of another Medusa refund even when PayPal answered it without an amount', async () => {
    const other = payPalRefund({ id: 'REF9', custom_id: `medusa-refund.${'ab'.repeat(32)}`, amount: undefined });
    mockPayPal({ ...capturedOrderRoute(other), ...refundRoute });

    await expect(refund()).rejects.toMatchObject({ type: MedusaError.Types.NOT_ALLOWED });
  });

  it('tells to refund in PayPal when Medusa shows as much refunded as PayPal for an older Medusa refund without key', async () => {
    mockPayPal({ ...capturedOrderRoute(payPalRefund({ id: 'REF9', custom_id: 'medusa-refund' })), ...refundRoute });

    await expect(refund()).rejects.toThrow(
      'if Medusa shows as much refunded as PayPal, refund further amounts of this payment directly in PayPal; reconciliation records them',
    );
  });

  it('lists the idempotency keys of every refund made in PayPal, comma separated', async () => {
    mockPayPal({
      ...capturedOrderRoute(payPalRefund({ id: 'REF7' }), payPalRefund({ id: 'REF8' })),
      ...refundRoute,
    });

    await expect(refund()).rejects.toThrow(
      'PayPal holds refund REF7, REF8 that Medusa has not booked; if Medusa shows less refunded for this payment than PayPal, record it first with idempotency key paypal-refund:REF7:3.00, paypal-refund:REF8:3.00, then refund only',
    );
  });

  it('does not call a booked refund failed that PayPal completed when it refuses for a refund made in PayPal', async () => {
    const booked = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_0' });
    mockPayPal({ ...capturedOrderRoute(booked, payPalRefund({ id: 'REF8' })), ...refundRoute });

    await expect(refund(sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF9'] }))).rejects.toThrow(
      'PayPal holds refund REF8 that Medusa has not booked; if Medusa shows less refunded for this payment than PayPal, record it first with idempotency key paypal-refund:REF8:3.00, then refund only',
    );
  });

  it('names only the refunds made in PayPal to record while another Medusa refund is unbooked too', async () => {
    const otherMedusaRefund = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_0' });
    mockPayPal({ ...capturedOrderRoute(otherMedusaRefund, payPalRefund({ id: 'REF8' })), ...refundRoute });

    await expect(refund()).rejects.toThrow(
      'PayPal holds refund REF8 that Medusa has not booked; if Medusa shows less refunded for this payment than PayPal, record it first with idempotency key paypal-refund:REF8:3.00, then refund only what is still owed; if Medusa shows as much refunded as PayPal, refund further amounts of this payment directly in PayPal; reconciliation records them; PayPal also holds refund REF9 of another Medusa refund: do not record it now, once the refunds above are recorded a retry tells how to handle it (capture CAP1)',
    );
  });

  it.each([
    ['a foreign refund', payPalRefund({ id: 'REF9' })],
    ['an older Medusa refund without key', payPalRefund({ id: 'REF9', custom_id: 'medusa-refund' })],
  ])(
    'names the amount in the key to record %s, so that Medusa never sees the key with another amount',
    async (_name, held) => {
      mockPayPal({ ...capturedOrderRoute(held), ...refundRoute });

      await expect(refund()).rejects.toMatchObject({
        message: stringMatching(/^(?!.*suffix).*with idempotency key paypal-refund:REF9:3\.00[,;]/),
      });
    },
  );
});
