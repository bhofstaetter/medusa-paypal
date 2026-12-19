import { PaymentActions } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import type { PaymentLinkCollection } from '../lib/collections';
import {
  completionOfMatchingSession,
  pendingSessionOf,
  pendingSessionOfOpenAmount,
  storefrontSessionOf,
} from '../lib/session';

type PaymentLinkSession = NonNullable<NonNullable<PaymentLinkCollection['payment_sessions']>[number]>;

const PROVIDER = 'pp_paypal_paypal';
const sessionOf = (overrides: Partial<PaymentLinkSession> = {}): PaymentLinkSession => ({
  id: 'payses_1',
  provider_id: PROVIDER,
  status: 'pending',
  amount: 10,
  currency_code: 'eur',
  data: { intent: 'AUTHORIZE' },
  ...overrides,
});
const collectionOf = (overrides: Partial<PaymentLinkCollection> = {}): PaymentLinkCollection => ({
  id: 'paycol_1',
  status: 'not_paid',
  amount: 10,
  currency_code: 'eur',
  payment_sessions: [sessionOf()],
  ...overrides,
});

describe('completionOfMatchingSession', () => {
  it('settles the PayPal session as authorized', () => {
    expect(completionOfMatchingSession(collectionOf(), PROVIDER)).toEqual({
      session_id: 'payses_1',
      amount: 10,
      action: PaymentActions.AUTHORIZED,
    });
  });

  it('settles a session with intent CAPTURE as successful', () => {
    const collection = collectionOf({ payment_sessions: [sessionOf({ data: { intent: 'CAPTURE' } })] });

    expect(completionOfMatchingSession(collection, PROVIDER).action).toBe(PaymentActions.SUCCESSFUL);
  });

  it('settles a session without data as authorized', () => {
    const collection = collectionOf({ payment_sessions: [sessionOf({ data: null })] });

    expect(completionOfMatchingSession(collection, PROVIDER).action).toBe(PaymentActions.AUTHORIZED);
  });

  it('picks the session of the provider among others and tolerates empty entries', () => {
    const collection = collectionOf({
      payment_sessions: [null, sessionOf({ id: 'payses_other', provider_id: 'pp_system_default' }), sessionOf()],
    });

    expect(completionOfMatchingSession(collection, PROVIDER).session_id).toBe('payses_1');
  });

  it('compares the currency regardless of case', () => {
    const collection = collectionOf({ currency_code: 'EUR', payment_sessions: [sessionOf({ currency_code: 'eur' })] });

    expect(completionOfMatchingSession(collection, PROVIDER).session_id).toBe('payses_1');
  });

  it.each([
    ['no sessions', { payment_sessions: [] }, /No PayPal payment was started/],
    ['no session list', { payment_sessions: null }, /No PayPal payment was started/],
    ['only sessions of other providers', { payment_sessions: [sessionOf({ provider_id: 'x' })] }, /No PayPal payment/],
    ['another amount', { payment_sessions: [sessionOf({ amount: 9 })] }, /does not match the open amount/],
    ['another currency', { payment_sessions: [sessionOf({ currency_code: 'usd' })] }, /does not match the open amount/],
  ])('refuses a collection with %s', (_name, overrides, message) => {
    expect(() => completionOfMatchingSession(collectionOf(overrides), PROVIDER)).toThrow(message);
  });
});

describe('pendingSessionOfOpenAmount', () => {
  it('finds the pending PayPal session over the open amount', () => {
    expect(pendingSessionOfOpenAmount(collectionOf({ currency_code: 'EUR' }), PROVIDER)?.id).toBe('payses_1');
  });

  it.each([
    ['no sessions', { payment_sessions: [] }],
    ['no session list', { payment_sessions: null }],
    ['only sessions of other providers', { payment_sessions: [sessionOf({ provider_id: 'x' })] }],
    ['an errored session', { payment_sessions: [sessionOf({ status: 'error' })] }],
    ['an authorized session', { payment_sessions: [sessionOf({ status: 'authorized' })] }],
    ['another amount', { payment_sessions: [sessionOf({ amount: 9 })] }],
    ['another currency', { payment_sessions: [sessionOf({ currency_code: 'usd' })] }],
  ])('finds nothing for a collection with %s', (_name, overrides) => {
    expect(pendingSessionOfOpenAmount(collectionOf(overrides), PROVIDER)).toBeUndefined();
  });
});

describe('pendingSessionOf', () => {
  it('finds the pending PayPal session over any amount', () => {
    const collection = collectionOf({ payment_sessions: [sessionOf({ amount: 9 })] });

    expect(pendingSessionOf(collection, PROVIDER)?.id).toBe('payses_1');
  });

  it.each([
    ['no session list', { payment_sessions: null }],
    ['only sessions of other providers', { payment_sessions: [sessionOf({ provider_id: 'x' })] }],
    ['an authorized session', { payment_sessions: [sessionOf({ status: 'authorized' })] }],
  ])('finds nothing for a collection with %s', (_name, overrides) => {
    expect(pendingSessionOf(collectionOf(overrides), PROVIDER)).toBeUndefined();
  });
});

describe('storefrontSessionOf', () => {
  it('passes the PayPal order, intent and disabled funding sources to the storefront', () => {
    expect(
      storefrontSessionOf({ paypal_order_id: 'ORDER1', intent: 'CAPTURE', disable_funding: ['card'], amount: '10.00' }),
    ).toStrictEqual({ paypal_order_id: 'ORDER1', intent: 'CAPTURE', disable_funding: ['card'] });
  });

  // Measured in the sandbox: the buttons approve in a popup or overlay and never reach return_url; the return route
  // completes carts, so a link page must not send the buyer there
  it('hands out no approve_url, so link pages keep the buttons', () => {
    expect(
      storefrontSessionOf({
        paypal_order_id: 'ORDER1',
        intent: 'CAPTURE',
        approve_url: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER1',
      }),
    ).toStrictEqual({ paypal_order_id: 'ORDER1', intent: 'CAPTURE' });
  });

  it('leaves disable_funding out when the session has none', () => {
    expect(storefrontSessionOf({ paypal_order_id: 'ORDER1', intent: 'AUTHORIZE' })).toStrictEqual({
      paypal_order_id: 'ORDER1',
      intent: 'AUTHORIZE',
    });
  });
});
