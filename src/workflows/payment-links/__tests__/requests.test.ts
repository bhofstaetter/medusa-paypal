import { describe, expect, it } from 'vitest';

import { completionOf, orderIdOf, tokenOf } from '../lib/requests';

describe('tokenOf', () => {
  it('reads the token of the body', () => {
    expect(tokenOf({ token: 'abc' })).toBe('abc');
  });

  it('reads a missing token as empty, so it matches no payment link', () => {
    expect(tokenOf({})).toBe('');
  });

  it.each([{ token: 1 }, { token: 'abc', extra: true }, null, 'abc'])('rejects %j', (body) => {
    expect(() => tokenOf(body)).toThrow(/./);
  });
});

describe('request rejection', () => {
  it('lists every problem of the body in the message', () => {
    expect(() => tokenOf({ token: 1, extra: true })).toThrow(/; /);
  });
});

describe('orderIdOf', () => {
  it('reads the order id of the body', () => {
    expect(orderIdOf({ order_id: 'order_1' })).toBe('order_1');
  });

  it('rejects an empty order id with the reason', () => {
    expect(() => orderIdOf({ order_id: '' })).toThrow(/>=1 characters|at least 1/);
  });

  it.each([{}, { order_id: 1 }, { order_id: 'order_1', extra: true }])('rejects %j', (body) => {
    expect(() => orderIdOf(body)).toThrow(/./);
  });
});

describe('completionOf', () => {
  it('reads the token and the PayPal funding source of the body', () => {
    expect(completionOf({ token: 'abc', paypal_funding_source: 'card' })).toEqual({
      token: 'abc',
      paypal_funding_source: 'card',
    });
  });

  it('reads a body without funding source like tokenOf', () => {
    expect(completionOf({})).toEqual({ token: '' });
  });

  it('drops a funding source that is no string instead of refusing the payment', () => {
    expect(completionOf({ token: 'abc', paypal_funding_source: { card: true } })).toEqual({ token: 'abc' });
  });

  it.each([{ token: 1 }, { token: 'abc', extra: true }, null])('rejects %j', (body) => {
    expect(() => completionOf(body)).toThrow(/./);
  });
});
