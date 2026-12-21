import { describe, expect, it } from 'vitest';

import { recordedRefundIdOf } from '../lib/refunds';

describe('recordedRefundIdOf', () => {
  it.each([
    ['no idempotency key', undefined, undefined],
    ['a key of a refund Medusa made', 'refund_1', undefined],
    ['a recorded key with its amount', 'paypal-refund:REF1:10.00', 'REF1'],
  ])('reads %s', (_name, key, id) => {
    expect(recordedRefundIdOf(key)).toBe(id);
  });
});
