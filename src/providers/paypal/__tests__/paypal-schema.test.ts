import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationAged,
  authorizedPayments,
  convertedReceivableBreakdown,
  feeCapture,
  order,
  payableBreakdown,
  payPalRefund,
} from '../_testing';
import { snapshotMismatches, specViolations } from './paypal-spec';
import { exchange as recordedExchange, recordedEvent, recordedSearchPage } from './recorded';
import { transactionOf, VERIFIED } from './unrecordable';

const exchange = { method: 'POST', path: '/v2/checkout/orders', status: 200, reply: undefined };
const orderRequest = (overrides: object = {}) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the recorded request of create order is an object
  JSON.stringify({ ...(recordedExchange('order-created', 'create order').request.body as object), ...overrides });

const verify = (event: object) =>
  specViolations({
    method: 'POST',
    path: '/v1/notifications/verify-webhook-signature',
    status: 200,
    reply: VERIFIED,
    body: JSON.stringify({
      auth_algo: 'SHA256withRSA',
      cert_url: 'https://api.paypal.com/cert.pem',
      transmission_id: 'tx1',
      transmission_sig: 'sig',
      transmission_time: '2026-01-01T00:00:00Z',
      webhook_id: 'WH1',
      webhook_event: event,
    }),
  });

describe('PayPal spec snapshot', () => {
  it('is unchanged compared to SOURCE.json', () => {
    expect(snapshotMismatches()).toEqual([]);
  });
});

const read = (path: string, reply: unknown) =>
  specViolations({ method: 'GET', path, status: 200, body: undefined, reply });

const search = (query: string) =>
  specViolations({
    method: 'GET',
    path: `/v1/reporting/transactions?${query}`,
    status: 200,
    body: undefined,
    reply: recordedSearchPage([{ transaction_info: transactionOf('T0006', 'S') }]),
  });

describe('specViolations', () => {
  it('accepts a valid create order request', () => {
    expect(specViolations({ ...exchange, body: orderRequest() })).toEqual([]);
  });

  it('reports an invalid request body', () => {
    expect(specViolations({ ...exchange, body: orderRequest({ intent: 'FOO' }) })).toEqual([
      expect.stringContaining('POST /v2/checkout/orders request: /intent must be equal to one of the allowed values'),
    ]);
  });

  it('reports an invalid response body', () => {
    expect(specViolations({ ...exchange, body: orderRequest(), reply: { id: 'ORDER1', status: 'FOO' } })).toEqual([
      expect.stringContaining(
        'POST /v2/checkout/orders response 200: /status must be equal to one of the allowed values',
      ),
    ]);
  });

  it('matches reauthorize by method and path', () => {
    const reauthorize = { method: 'POST', path: '/v2/payments/authorizations/AUTH1/reauthorize', status: 201 };

    expect(
      specViolations({ ...reauthorize, body: '{"amount":{"currency_code":"EUR","value":"10.50"}}', reply: undefined }),
    ).toEqual([]);
    expect(specViolations({ ...reauthorize, body: '{"amount":{"currency_code":"EUR"}}', reply: undefined })).toEqual([
      expect.stringContaining("/amount must have required property 'value'"),
    ]);
  });

  it('validates query parameters of Transaction Search', () => {
    const window = 'start_date=2026-01-01T00%3A00%3A00Z&end_date=2026-01-10T00%3A00%3A00Z';

    expect(search(`${window}&page_size=500&page=1&balance_affecting_records_only=N`)).toEqual([]);
    expect(search(`${window}&page_size=501`)).toEqual([expect.stringContaining('query parameter page_size')]);
    expect(search('end_date=2026-01-10T00%3A00%3A00Z')).toEqual([
      'GET /v1/reporting/transactions request: query parameter start_date is required',
    ]);
    expect(search(`${window}&foo=1`)).toEqual([
      'GET /v1/reporting/transactions request: query parameter foo is not declared by the operation',
    ]);
  });

  it('reports a request without an operation in the spec', () => {
    expect(specViolations({ ...exchange, path: '/v2/checkout/nothing', body: undefined })).toEqual([
      'POST /v2/checkout/nothing: no operation in the PayPal spec snapshot',
    ]);
  });

  it('reports a body for an operation without request body', () => {
    expect(
      specViolations({ method: 'GET', path: '/v2/checkout/orders/ORDER1', status: 200, body: '{}', reply: undefined }),
    ).toEqual(['GET /v2/checkout/orders/{id} request: request body sent, but the operation has none']);
  });

  it('validates the webhook resource by event type', () => {
    const event = recordedEvent('PAYMENT.CAPTURE.PENDING');

    expect(verify(event)).toEqual([]);
    expect(verify({ ...event, resource: { ...event.resource, status: 'FOO' } })).toEqual([
      expect.stringContaining('/status must be equal to one of'),
    ]);
  });

  it('accepts the fee breakdowns the fixtures carry', () => {
    expect([
      read('/v2/checkout/orders/ORDER1', order('COMPLETED', { captures: [feeCapture(convertedReceivableBreakdown)] })),
      read('/v2/payments/refunds/REF1', payPalRefund({ seller_payable_breakdown: payableBreakdown })),
    ]).toEqual([[], []]);
  });

  it('reports a fee breakdown that does not match the spec', () => {
    const broken = feeCapture({ gross_amount: { currency_code: 'EUR' } });

    expect(
      specViolations({
        method: 'GET',
        path: '/v2/checkout/orders/ORDER1',
        status: 200,
        body: undefined,
        reply: order('COMPLETED', { captures: [broken] }),
      }),
    ).toEqual([
      expect.stringContaining("seller_receivable_breakdown/gross_amount must have required property 'value'"),
    ]);
  });
});

describe('authorization fixtures', () => {
  const recordedAt = new Date('2026-12-12T22:58:24.889Z');
  const recorded = { create_time: '2026-12-12T22:58:24Z', expiration_time: '2027-01-10T22:58:24Z' };
  const payPalTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  const validityOf = (times: typeof recorded) => Date.parse(times.expiration_time) - Date.parse(times.create_time);

  afterEach(() => {
    vi.useRealTimers();
  });

  it('date a new authorization like a recorded PayPal authorization', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: recordedAt });

    expect(authorizationAged('AUTH1', 0)).toMatchObject(recorded);
  });

  it('give the shared authorization the times PayPal returns', () => {
    expect(authorizedPayments.authorizations).toEqual([
      expect.objectContaining({
        create_time: expect.stringMatching(payPalTime),
        expiration_time: expect.stringMatching(payPalTime),
      }),
    ]);
    expect(authorizedPayments.authorizations.map(validityOf)).toEqual([validityOf(recorded)]);
  });
});
