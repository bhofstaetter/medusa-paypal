import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../../providers/paypal/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  canceledOrderSince,
  paymentRow,
  paypalOrder,
  sessionRow,
  setup,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';

afterEach(() => {
  vi.unstubAllGlobals();
});

const openAuthorization = paypalOrder({ authorizations: [authorization('CREATED', 5)] });
const canceledRow = sessionRow({ payment: paymentRow(), ...canceledOrderSince(2) });
const orphanRow = sessionRow({ payment: paymentRow() });
const kindsOf = (events: { data: unknown }[]) =>
  events.map(({ data }) => (typeof data === 'object' && data !== null && 'kind' in data ? data.kind : undefined));
const voidRequestsOf = (requests: { url: string }[]) => requests.filter(({ url }) => url.endsWith('/void'));

async function reconcile(row: Record<string, unknown>, autoVoid: string | undefined) {
  const world = setup([row], { ORDER1: openAuthorization });
  vi.stubGlobal('fetch', world.fetchStub);
  await reconcilePayPalPayments(world.container, { ...ENV, PAYPAL_RECONCILIATION_AUTO_VOID: autoVoid }, NOW);
  return {
    canceled: world.canceled,
    voids: voidRequestsOf(world.requests).length,
    kinds: kindsOf(world.events),
  };
}

describe('PAYPAL_RECONCILIATION_AUTO_VOID', () => {
  it.each([undefined, '', 'true'])('voids an orphaned authorization as before when it is "%s"', async (value) => {
    expect(await reconcile(orphanRow, value)).toEqual({
      canceled: ['pay_1'],
      voids: 0,
      kinds: ['authorization-without-order'],
    });
  });

  it('voids the authorization of a canceled order as before when it is unset', async () => {
    expect(await reconcile(canceledRow, undefined)).toEqual({ canceled: ['pay_1'], voids: 0, kinds: [] });
  });

  it('only reports an orphaned authorization when it is false', async () => {
    expect(await reconcile(orphanRow, 'false')).toEqual({
      canceled: [],
      voids: 0,
      kinds: ['authorization-void-disabled'],
    });
  });

  it('does not void an orphaned authorization at PayPal when it is false and the payment does not exist', async () => {
    expect(await reconcile(sessionRow(), 'false')).toEqual({
      canceled: [],
      voids: 0,
      kinds: ['authorization-void-disabled'],
    });
    expect(await reconcile(sessionRow(), undefined)).toMatchObject({
      voids: 1,
      kinds: ['authorization-without-order'],
    });
  });

  it('only reports the open authorization of a canceled order when it is false', async () => {
    expect(await reconcile(canceledRow, 'false')).toEqual({
      canceled: [],
      voids: 0,
      kinds: ['canceled-order-authorization-open'],
    });
  });

  it('rejects a typo instead of silently voiding', async () => {
    await expect(reconcile(orphanRow, 'False')).rejects.toThrow('PAYPAL_RECONCILIATION_AUTO_VOID');
  });
});

describe('PAYPAL_RECONCILIATION_AUTO_VOID with Transaction Search', () => {
  const TX = {
    transaction_info: {
      transaction_id: 'TX1',
      transaction_event_code: 'T1300',
      transaction_initiation_date: HOURS_AGO(3).toISOString(),
      transaction_amount: { currency_code: 'EUR', value: '10.50' },
      custom_field: 'payses_01HZ0000000000000000000001',
    },
  };

  it.each([
    ['false', 0, 'authorization-void-disabled'],
    [undefined, 1, 'authorization-without-session'],
  ])('with "%s" sends %i void requests for a session-less authorization', async (value, voids, kind) => {
    const calls = mockPayPal({
      [`GET /v1/reporting/transactions?start_date=2025-12-11T12%3A00%3A00Z&end_date=2026-01-10T12%3A00%3A00Z&fields=transaction_info&balance_affecting_records_only=N&page_size=500&page=1`]:
        { body: { transaction_details: [TX], total_pages: 1 } },
      'GET /v2/payments/authorizations/TX1': { body: { id: 'TX1', status: 'CREATED' } },
      'POST /v2/payments/authorizations/TX1/void': { status: 204 },
    });
    const world = setup([], {});

    await reconcilePayPalPayments(
      world.container,
      { ...ENV, PAYPAL_TRANSACTION_SEARCH: 'true', PAYPAL_RECONCILIATION_AUTO_VOID: value },
      NOW,
    );

    expect({
      voids: calls.filter(({ path }) => path.endsWith('/void')).length,
      kinds: kindsOf(world.events),
    }).toEqual({ voids, kinds: [kind] });
  });
});
