import { describe, expect, it } from 'vitest';

import { paymentLinkItemsOf } from '../lib/items';
import { paymentLinkStatusOf } from '../lib/status';

describe('paymentLinkStatusOf', () => {
  it.each([
    ['not_paid', 'open'],
    ['awaiting', 'open'],
    ['authorized', 'paid'],
    ['partially_authorized', 'partially_paid'],
    ['partially_captured', 'partially_paid'],
    ['completed', 'paid'],
    ['canceled', undefined],
  ])('maps the collection status %s to %s', (collectionStatus, expected) => {
    expect(paymentLinkStatusOf(collectionStatus)).toBe(expected);
  });
});

describe('paymentLinkItemsOf', () => {
  it('keeps only id, title, quantity and total of each item', () => {
    const items = [
      { id: 'ordli_1', title: 'Kachelofen', quantity: 2, total: 200, unit_price: 100, variant_sku: 'OVEN-M' },
    ];

    expect(paymentLinkItemsOf(items)).toEqual([{ id: 'ordli_1', title: 'Kachelofen', quantity: 2, total: 200 }]);
  });

  it('skips missing items and defaults missing values', () => {
    expect(paymentLinkItemsOf([null, { id: 'ordli_1' }])).toEqual([
      { id: 'ordli_1', title: '', quantity: 0, total: 0 },
    ]);
  });
});
