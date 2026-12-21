import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isUnknownToPayPal } from '../client';
import { recordedBody } from './recorded';
import { type ApiReply, json, retrieve, stubPayPal } from './transport-stub';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const declined = recordedBody<Record<string, unknown>>('order-created', 'authorize declined');
const notFound = recordedBody<Record<string, unknown>>('order-created', 'get order unknown');

const failureOf = async (reply: ApiReply) => {
  stubPayPal({ api: [reply, reply, reply] });
  const result = retrieve().catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  return result;
};

const unreadable = () =>
  Promise.resolve(
    Object.assign(new Response('', { status: 500 }), {
      text: () => Promise.reject(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'stream broke')),
    }),
  );

describe('error reports', () => {
  it('lists all issues of the error details', async () => {
    // Deliberately synthetic details: one without an issue between two issues
    const error = await failureOf(
      json({ ...declined, details: [{ issue: 'A_ISSUE' }, {}, { issue: 'B_ISSUE' }] }, 422),
    );

    expect(error).toMatchObject({
      message: 'PayPal get order failed: 422 A_ISSUE, B_ISSUE (debug id debug6)',
      paypalIssues: ['A_ISSUE', 'B_ISSUE'],
    });
  });

  it('falls back to the error name and then to UNKNOWN', async () => {
    const named = await failureOf(json({ ...notFound, details: [{}] }, 404));
    const unnamed = await failureOf(json({}, 404));

    expect([named, unnamed]).toMatchObject([
      { message: 'PayPal get order failed: 404 RESOURCE_NOT_FOUND (debug id debug15)' },
      { message: 'PayPal get order failed: 404 UNKNOWN' },
    ]);
  });

  it('adds the debug id only when there is one', async () => {
    const { debug_id: _debugId, ...unidentified } = notFound;
    const withId = await failureOf(json({ ...notFound, debug_id: 'body1' }, 404));
    const withoutId = await failureOf(json(unidentified, 404));

    expect([withId, withoutId]).toMatchObject([
      { message: 'PayPal get order failed: 404 INVALID_RESOURCE_ID (debug id body1)' },
      { message: 'PayPal get order failed: 404 INVALID_RESOURCE_ID' },
    ]);
  });

  it('keeps the debug id of an unparsable success answer', async () => {
    const error = await failureOf(new Response('<html>', { headers: { 'PayPal-Debug-Id': 'dbg1' } }));

    expect(error).toMatchObject({
      message: 'PayPal get order failed: 200 INVALID_JSON_RESPONSE (debug id dbg1)',
      debugId: 'dbg1',
    });
  });

  it('keeps the debug id of an unparsable error answer', async () => {
    const error = await failureOf(new Response('<html>', { status: 404, headers: { 'PayPal-Debug-Id': 'dbg2' } }));

    expect(error).toMatchObject({ message: 'PayPal get order failed: 404 INVALID_JSON_RESPONSE (debug id dbg2)' });
  });

  // Deleting a payment collection unlinks it on this answer alone, so only PayPal's own answer counts, not a proxy's 404
  it('takes only PayPal answering that it does not know the order as an unknown order', async () => {
    const unknown = await failureOf(json(notFound, 404));
    const fromProxy = await failureOf(new Response('<html>', { status: 404 }));
    const otherJson = await failureOf(json({ error: 'not found' }, 404));

    expect([unknown, fromProxy, otherJson].map(isUnknownToPayPal)).toEqual([true, false, false]);
  });

  it('takes only the status 404 of an error of PayPal as an unknown order', async () => {
    const wrongStatus = await failureOf(json(notFound, 400));
    const lookalike = { httpStatus: 404, hasIssue: () => true };

    expect(wrongStatus).toMatchObject({ httpStatus: 400, paypalIssues: ['INVALID_RESOURCE_ID'] });
    expect([wrongStatus, lookalike].map(isUnknownToPayPal)).toEqual([false, false]);
  });

  it('takes the issue RESOURCE_NOT_FOUND of a 404 as an unknown order too', async () => {
    const byResource = await failureOf(json({ ...notFound, details: [{ issue: 'RESOURCE_NOT_FOUND' }] }, 404));

    expect(isUnknownToPayPal(byResource)).toBe(true);
  });

  it('reports a lost connection as NETWORK_ERROR after retrying', async () => {
    const { apiRequests } = stubPayPal({ api: ['network-error', 'network-error', 'network-error'] });
    const result = retrieve().catch((error: unknown) => error);

    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ message: 'PayPal get order failed: 0 NETWORK_ERROR', httpStatus: 0 });
    expect(apiRequests()).toHaveLength(3);
  });

  it('passes on a failure while reading an error answer', async () => {
    expect(await failureOf(unreadable)).toMatchObject({ message: 'stream broke' });
  });
});
