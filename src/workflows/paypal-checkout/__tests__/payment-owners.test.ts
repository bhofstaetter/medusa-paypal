import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { containerOf, projectedRow } from '../../payment-links/_testing';
import type { Row } from '../../payment-links/_testing';
import { paymentById } from '../payment-owners';

const payments: Row[] = [
  { id: 'pay_1', amount: 10, provider_id: 'pp_paypal_paypal' },
  { id: 'pay_2', amount: 20, provider_id: 'pp_paypal_paypal' },
];
const query = containerOf({
  query: {
    graph: ({ entity, fields, filters }: { entity: string; fields: string[]; filters: { id: string } }) => {
      const found = entity === 'payment' ? payments.filter((payment) => payment['id'] === filters.id) : [];
      return Promise.resolve({ data: found.map((payment) => projectedRow(payment, fields)) });
    },
  },
}).resolve(ContainerRegistrationKeys.QUERY);

describe('paymentById', () => {
  it('returns the asked fields of the payment with the id, not of another payment', async () => {
    await expect(paymentById(query, 'pay_2', ['id', 'amount'])).resolves.toEqual({ id: 'pay_2', amount: 20 });
  });

  it('returns nothing for an unknown payment', async () => {
    await expect(paymentById(query, 'pay_3', ['id'])).resolves.toBeUndefined();
  });
});
