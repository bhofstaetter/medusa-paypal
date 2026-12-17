import { describe, expect, it } from 'vitest';

import { openPaymentCollectionOf } from '../lib/open-payment-collection';

const collection = (status: string, amount: number | string) => ({ status, amount, currency_code: 'eur' });

describe('openPaymentCollectionOf', () => {
  it.each(['not_paid', 'awaiting'])('findet eine Collection mit Status %s', (status) => {
    expect(openPaymentCollectionOf([collection('completed', 10), collection(status, '40')])?.amount).toBe('40');
  });

  it.each(['authorized', 'partially_authorized', 'completed', 'canceled'])('ignoriert Status %s', (status) => {
    expect(openPaymentCollectionOf([collection(status, 40)])).toBeUndefined();
  });

  it('ignoriert Betrag 0 und fehlende Collections', () => {
    expect(openPaymentCollectionOf([collection('not_paid', 0)])).toBeUndefined();
    expect(openPaymentCollectionOf(undefined)).toBeUndefined();
  });
});
