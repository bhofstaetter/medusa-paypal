import { afterEach, describe, expect, it, vi } from 'vitest';

import { recordedSearchPage } from '../../../providers/paypal/__tests__/recorded';
import { transactionOf } from '../../../providers/paypal/__tests__/unrecordable';
import { mockPayPal } from '../../../providers/paypal/_testing';
import { configRegistrationOf } from '../../paypal-checkout/_testing';
import {
  ENV,
  HOURS_AGO,
  NOW,
  authorization,
  canceledOrderSince,
  paymentRow,
  paypalOrder,
  emptyHistory,
  searchRoute,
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

  it('cancels nothing in Medusa and says so when PayPal is no longer set up at the moment of the void', async () => {
    const world = setup([orphanRow], { ORDER1: openAuthorization });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      // the order was read with the client of the run; the void asks for its own client
      if (url.includes('/v2/checkout/orders/')) {
        Object.assign(world.registrations, configRegistrationOf());
      }
      return world.fetchStub(url, init);
    });

    await reconcilePayPalPayments(world.container, ENV, NOW);

    expect(world.canceled).toEqual([]);
    expect(world.logs.some((log) => log.includes('PayPal is not set up in medusa-config.ts'))).toBe(true);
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
      ...transactionOf('T1300', 'S'),
      transaction_id: 'TX1',
      transaction_initiation_date: HOURS_AGO(3).toISOString(),
      transaction_amount: { currency_code: 'EUR', value: '10.50' },
      custom_field: 'payses_01HZ0000000000000000000001',
    },
  };

  // It may belong to another shop or app on the same PayPal account
  it.each(['false', undefined])(
    'with "%s" never voids a session-less authorization, only reports it',
    async (value) => {
      const calls = mockPayPal({
        [searchRoute()]: { body: recordedSearchPage([TX]) },
        ...emptyHistory,
        'GET /v2/payments/authorizations/TX1': { body: { id: 'TX1', status: 'CREATED' } },
      });
      const world = setup([], {});

      await reconcilePayPalPayments(world.container, { ...ENV, PAYPAL_RECONCILIATION_AUTO_VOID: value }, NOW);

      expect({
        voids: calls.filter(({ path }) => path.endsWith('/void')).length,
        kinds: kindsOf(world.events),
      }).toEqual({ voids: 0, kinds: ['authorization-without-session'] });
    },
  );
});
