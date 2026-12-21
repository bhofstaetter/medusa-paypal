import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  capturedOrderRoute,
  createService,
  mockPayPal,
  objectContaining,
  order,
  payPalRefund,
  sessionData,
  stringContaining,
  stringMatching,
} from '../_testing';
import { recordedBody } from './recorded';
import { notStringMatching, sentField } from './sent';

afterEach(() => vi.unstubAllGlobals());

const replacement = (value: string) => payPalRefund({ id: 'REF2', amount: { currency_code: 'EUR', value } });

const recordExcess = (data: Record<string, unknown>, refundId: string, amount: number) =>
  createService().service.refundPayment({ amount, data, context: { idempotency_key: `paypal-refund:${refundId}` } });

describe('refundPayment while PayPal holds refunds Medusa has not booked', () => {
  const captured = sessionData({ capture_id: 'CAP1' });
  const refundRoute = {
    'POST /v2/payments/captures/CAP1/refund': { status: 201, body: { id: 'REF1', status: 'COMPLETED' } },
  };
  const refund = (data = captured) =>
    createService().service.refundPayment({ amount: 3, data, context: { idempotency_key: 'refund_1' } });

  it('does not take the money PayPal holds for a dispute for a refund Medusa has not booked', async () => {
    // The disputed order as recorded: PayPal lists its hold as a PENDING refund carrying the session id
    const calls = mockPayPal({
      'GET /v2/checkout/orders/ORDER1': { body: recordedBody('dispute-hold', 'get order after dispute') },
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

  const failedMedusaRefund = payPalRefund({ id: 'REF1', status: 'FAILED', custom_id: 'medusa-refund.refund_0' });
  const afterFailedRefund = sessionData({ capture_id: 'CAP1', paypal_refund_ids: ['REF1'] });

  it('refunds when a refund made in PayPal replaces a booked refund that failed at PayPal', async () => {
    const calls = mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, replacement('3.00')),
      'POST /v2/payments/captures/CAP1/refund': { status: 201, body: { id: 'REF3', status: 'COMPLETED' } },
    });

    const result = await refund(afterFailedRefund);

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET', 'POST'],
      ids: ['REF1', 'REF3'],
    });
  });

  it('refuses when refunds made in PayPal exceed the booked refunds that failed at PayPal and names the excess to record', async () => {
    const calls = mockPayPal({ ...capturedOrderRoute(failedMedusaRefund, replacement('5.00')), ...refundRoute });

    await expect(refund(afterFailedRefund)).rejects.toThrow(
      'PayPal refunds REF2 exceed refunds REF1 that Medusa booked and that failed at PayPal; if Medusa shows less refunded for this payment than PayPal, record REF2 with idempotency key paypal-refund:REF2:2.00 and amount 2.00 EUR (capture CAP1)',
    );
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  const unbookedMedusaRefund = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_0' });

  it('names only the refund made in PayPal and its excess while another Medusa refund is unbooked beside a failed one', async () => {
    mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, unbookedMedusaRefund, replacement('5.00')),
      ...refundRoute,
    });

    await expect(refund(afterFailedRefund)).rejects.toThrow(
      'PayPal refunds REF2 exceed refunds REF1 that Medusa booked and that failed at PayPal; if Medusa shows less refunded for this payment than PayPal, record REF2 with idempotency key paypal-refund:REF2:2.00 and amount 2.00 EUR; PayPal also holds refund REF9 of another Medusa refund: do not record it now, once the refunds above are recorded a retry tells how to handle it (capture CAP1)',
    );
  });

  it('records only the excess of a refund made in PayPal while another Medusa refund is unbooked beside a failed one', async () => {
    mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, unbookedMedusaRefund, replacement('5.00')),
      'GET /v2/payments/refunds/REF2': { body: replacement('5.00') },
    });

    const recorded = await recordExcess(afterFailedRefund, 'REF2', 2);

    expect(recorded.data?.['paypal_refund_booked_values']).toEqual({ REF2: '2.00' });
  });

  const keyedMedusaRefund = payPalRefund({ id: 'REF8', custom_id: 'medusa-refund.refund_2' });
  const coveredReplacement = capturedOrderRoute(failedMedusaRefund, keyedMedusaRefund, replacement('3.00'));

  it('tells to check the key of an unbooked Medusa refund when the refund made in PayPal only replaces a failed one', async () => {
    mockPayPal({ ...coveredReplacement, ...refundRoute });

    await expect(refund(afterFailedRefund)).rejects.toThrow(
      'PayPal refunds REF2 replace refunds REF1 that Medusa booked and that failed at PayPal; PayPal holds refund REF8 of another Medusa refund that Medusa has not booked yet; if a refund is in progress retry shortly, otherwise look in Medusa for a refund of this payment with idempotency key refund_2 (without a key: with id refund_2): if it is booked, do not record REF8 and refund further amounts of this payment directly in PayPal, reconciliation records them; if there is none, send the refund again with idempotency key refund_2 and amount 3.00 EUR (capture CAP1)',
    );
  });

  it('tells about the SHA-256 and its fallback only when the key of the unbooked Medusa refund is a hash', async () => {
    const hash = 'ab'.repeat(32);
    const hashedMedusaRefund = payPalRefund({ id: 'REF8', custom_id: `medusa-refund.${hash}` });
    mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, hashedMedusaRefund, replacement('3.00')),
      ...refundRoute,
    });

    await expect(refund(afterFailedRefund)).rejects.toThrow(
      `with idempotency key ${hash} (without a key: with id ${hash}; a 64-character hex value is the SHA-256 of the key): if it is booked, do not record REF8 and refund further amounts of this payment directly in PayPal, reconciliation records them; if there is none, send the refund again with idempotency key ${hash} and amount 3.00 EUR (if only the SHA-256 is known: only if Medusa shows less refunded for this payment than PayPal, use idempotency key paypal-refund:REF8:3.00 instead) (capture CAP1)`,
    );
  });

  it('mentions neither SHA-256 nor its fallback when the key of the unbooked Medusa refund is plain text', async () => {
    mockPayPal({ ...coveredReplacement, ...refundRoute });

    await expect(refund(afterFailedRefund)).rejects.toThrow(
      objectContaining({ message: notStringMatching(/SHA-256|if only|paypal-refund:REF8/) }),
    );
  });

  const hexKey = 'ab'.repeat(32);
  it.each([`x${hexKey}`, `${hexKey}x`])(
    'does not call %s a SHA-256 when it only contains 64 hex characters',
    async (key) => {
      mockPayPal({
        ...capturedOrderRoute(
          failedMedusaRefund,
          payPalRefund({ id: 'REF8', custom_id: `medusa-refund.${key}` }),
          replacement('3.00'),
        ),
        ...refundRoute,
      });

      await expect(refund(afterFailedRefund)).rejects.toThrow(
        objectContaining({ message: notStringMatching(/SHA-256|if only|paypal-refund:REF8/) }),
      );
    },
  );

  it.each([
    // Deliberately partial orders, built on the recorded COMPLETED order
    ['no purchase units', (({ purchase_units: _units, ...rest }) => rest)(order('COMPLETED'))],
    ['a purchase unit without payments', order('COMPLETED')],
    ['payments without refunds', order('COMPLETED', {})],
  ])('refunds when the PayPal order has %s', async (_name, body) => {
    const calls = mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body }, ...refundRoute });

    await refund();

    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST']);
  });

  it('refuses a new refund while PayPal holds an unbooked refund without an amount', async () => {
    mockPayPal({ ...capturedOrderRoute(payPalRefund({ id: 'REF9', amount: undefined })), ...refundRoute });

    await expect(refund()).rejects.toMatchObject({
      type: MedusaError.Types.NOT_ALLOWED,
      message: stringContaining('paypal-refund:REF9'),
    });
  });

  it('books an unbooked Medusa refund without a new PayPal refund when it is sent again under its key', async () => {
    const calls = mockPayPal({ ...coveredReplacement, ...refundRoute });

    const result = await createService().service.refundPayment({
      amount: 3,
      data: afterFailedRefund,
      context: { idempotency_key: 'refund_2' },
    });

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET'],
      ids: ['REF1', 'REF8'],
    });
  });

  it('records an unbooked Medusa refund under its PayPal refund id when only the hash of its key is known', async () => {
    mockPayPal({ ...coveredReplacement, 'GET /v2/payments/refunds/REF8': { body: keyedMedusaRefund } });

    const recorded = await recordExcess(afterFailedRefund, 'REF8', 3);

    expect(recorded.data?.['paypal_refund_ids']).toEqual(['REF1', 'REF8']);
  });

  it('records the excess of a refund made in PayPal over a booked refund that failed, then refunds again', async () => {
    const held = capturedOrderRoute(failedMedusaRefund, replacement('4.00'));
    const recording = mockPayPal({ ...held, 'GET /v2/payments/refunds/REF2': { body: replacement('4.00') } });

    const recorded = await recordExcess(afterFailedRefund, 'REF2', 1);

    expect(recording.map((call) => call.method)).toEqual(['GET', 'GET']);
    vi.unstubAllGlobals();
    const refunding = mockPayPal({
      ...held,
      'POST /v2/payments/captures/CAP1/refund': { status: 201, body: { id: 'REF3', status: 'COMPLETED' } },
    });
    const refunded = await refund(recorded.data);
    expect({
      methods: refunding.map((call) => call.method),
      ids: refunded.data?.['paypal_refund_ids'],
      booked: refunded.data?.['paypal_refund_booked_values'],
    }).toEqual({ methods: ['GET', 'POST'], ids: ['REF1', 'REF2', 'REF3'], booked: { REF2: '1.00' } });
  });

  it.each(['paypal-refund:REF9', 'paypal-refund:REF9:2', 'paypal-refund:REF9:3.00'])(
    'refuses to take its own PayPal refund again after it was recorded under %s',
    async (recordKey) => {
      const own = payPalRefund({ id: 'REF9', custom_id: 'medusa-refund.refund_1' });
      mockPayPal({ ...capturedOrderRoute(own), 'GET /v2/payments/refunds/REF9': { body: own } });
      const recorded = await createService().service.refundPayment({
        amount: 3,
        data: captured,
        context: { idempotency_key: recordKey },
      });
      vi.unstubAllGlobals();
      const calls = mockPayPal({ ...capturedOrderRoute(own), ...refundRoute });

      await expect(refund(recorded.data)).rejects.toMatchObject({
        type: MedusaError.Types.NOT_ALLOWED,
        message:
          'PayPal refund REF9 of this Medusa refund is already booked in Medusa under an idempotency key starting with paypal-refund:REF9; do not retry it (capture CAP1)',
      });
      expect(calls.map((call) => call.method)).toEqual(['GET']);
    },
  );

  it('still locks for a later refund made in PayPal after recording an excess', async () => {
    const held = capturedOrderRoute(failedMedusaRefund, replacement('4.00'));
    mockPayPal({ ...held, 'GET /v2/payments/refunds/REF2': { body: replacement('4.00') } });
    const recorded = await recordExcess(afterFailedRefund, 'REF2', 1);
    vi.unstubAllGlobals();
    const later = payPalRefund({ id: 'REF5', amount: { currency_code: 'EUR', value: '2.00' } });
    const calls = mockPayPal({ ...capturedOrderRoute(failedMedusaRefund, replacement('4.00'), later), ...refundRoute });

    await expect(refund(recorded.data)).rejects.toThrow(/refunds REF5 .*paypal-refund:REF5:2.00 and amount 2.00 EUR/);
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it.each([
    ['the whole refund', 4],
    ['more than the excess', 2],
  ])(
    'refuses to record %s when it exceeds a booked refund that failed and names the key to use',
    async (_name, amount) => {
      mockPayPal({
        ...capturedOrderRoute(failedMedusaRefund, replacement('4.00')),
        'GET /v2/payments/refunds/REF2': { body: replacement('4.00') },
      });

      await expect(recordExcess(afterFailedRefund, 'REF2', amount)).rejects.toThrow(
        `PayPal refund REF2 cannot be recorded in Medusa: amount ${amount}.00 EUR differs from the 1.00 EUR not covered by refunds REF1 that Medusa booked and that failed at PayPal; record it with idempotency key paypal-refund:REF2:1.00 and amount 1.00 EUR`,
      );
    },
  );

  it('names the key with the smaller amount when the advised key of an older Medusa refund without key exceeds what is bookable', async () => {
    const older = payPalRefund({
      id: 'REF9',
      custom_id: 'medusa-refund',
      amount: { currency_code: 'EUR', value: '4.00' },
    });
    mockPayPal({ ...capturedOrderRoute(failedMedusaRefund, older), ...refundRoute });
    await expect(refund(afterFailedRefund)).rejects.toThrow('record it with idempotency key paypal-refund:REF9:4.00;');
    vi.unstubAllGlobals();
    mockPayPal({ ...capturedOrderRoute(failedMedusaRefund, older), 'GET /v2/payments/refunds/REF9': { body: older } });

    await expect(recordExcess(afterFailedRefund, 'REF9', 4)).rejects.toThrow(
      'PayPal refund REF9 cannot be recorded in Medusa: amount 4.00 EUR differs from the 1.00 EUR not covered by refunds REF1 that Medusa booked and that failed at PayPal; record it with idempotency key paypal-refund:REF9:1.00 and amount 1.00 EUR',
    );
  });

  it('records a refund made in PayPal under a key with a suffix after the PayPal refund id', async () => {
    const calls = mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, replacement('4.00')),
      'GET /v2/payments/refunds/REF2': { body: replacement('4.00') },
    });

    const result = await createService().service.refundPayment({
      amount: 1,
      data: afterFailedRefund,
      context: { idempotency_key: 'paypal-refund:REF2:2' },
    });

    expect({
      paths: calls.map((call) => `${call.method} ${call.path}`),
      ids: result.data?.['paypal_refund_ids'],
    }).toEqual({
      paths: ['GET /v2/payments/refunds/REF2', 'GET /v2/checkout/orders/ORDER1'],
      ids: ['REF1', 'REF2'],
    });
  });

  it('records a refund made in PayPal beyond the replacement of a booked refund that failed', async () => {
    const extra = payPalRefund({ id: 'REF3', amount: { currency_code: 'EUR', value: '1.00' } });
    const calls = mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, replacement('3.00'), extra),
      'GET /v2/payments/refunds/REF3': { body: extra },
    });

    const result = await recordExcess(afterFailedRefund, 'REF3', 1);

    expect({ methods: calls.map((call) => call.method), ids: result.data?.['paypal_refund_ids'] }).toEqual({
      methods: ['GET', 'GET'],
      ids: ['REF1', 'REF3'],
    });
  });

  it('refuses to record a refund made in PayPal that replaces a booked refund that failed at PayPal', async () => {
    mockPayPal({
      ...capturedOrderRoute(failedMedusaRefund, replacement('3.00')),
      'GET /v2/payments/refunds/REF2': { body: replacement('3.00') },
    });

    await expect(
      createService().service.refundPayment({
        amount: 3,
        data: afterFailedRefund,
        context: { idempotency_key: 'paypal-refund:REF2' },
      }),
    ).rejects.toThrow(
      'PayPal refund REF2 cannot be recorded in Medusa: it replaces refunds REF1 that Medusa booked and that failed at PayPal',
    );
  });
});
