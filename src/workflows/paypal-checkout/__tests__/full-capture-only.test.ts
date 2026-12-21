import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { assertPayPalCaptureIsFull } from '../index';

function queryOf(payment: Record<string, unknown>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
  return { graph: () => Promise.resolve({ data: [payment] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;
}

const paypal = (captures: { amount: number }[]) => ({ provider_id: 'pp_paypal_paypal', amount: 100, captures });

describe('assertPayPalCaptureIsFull', () => {
  it('accepts the open amount of a payment without captures', async () => {
    await expect(assertPayPalCaptureIsFull(queryOf(paypal([])), 'pay_1', 100)).resolves.toBeUndefined();
  });

  it('rejects a partial amount', async () => {
    await expect(assertPayPalCaptureIsFull(queryOf(paypal([])), 'pay_1', 40)).rejects.toThrow(
      /only be captured in full/,
    );
  });

  it('measures the open amount as payment amount minus existing captures', async () => {
    const query = queryOf(paypal([{ amount: 30 }, { amount: 20 }]));

    await expect(assertPayPalCaptureIsFull(query, 'pay_1', 50)).resolves.toBeUndefined();
    await expect(assertPayPalCaptureIsFull(query, 'pay_1', 100)).rejects.toThrow(/50 is open, 100 was requested/);
  });

  it('rejects a payment that does not exist as not found', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the function uses
    const query = { graph: () => Promise.resolve({ data: [] }) } as unknown as Pick<RemoteQueryFunction, 'graph'>;

    await expect(assertPayPalCaptureIsFull(query, 'pay_missing', 100)).rejects.toMatchObject({
      type: MedusaError.Types.NOT_FOUND,
      message: 'Payment pay_missing not found',
    });
  });

  it('does not restrict payments of other providers', async () => {
    const query = queryOf({ provider_id: 'pp_system_default', amount: 100, captures: [] });

    await expect(assertPayPalCaptureIsFull(query, 'pay_1', 40)).resolves.toBeUndefined();
  });
});
