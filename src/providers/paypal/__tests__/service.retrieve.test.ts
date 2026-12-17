import { MedusaError } from '@medusajs/framework/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createService, mockPayPal, sessionData } from '../_testing';
import PayPalProviderService from '../service';

afterEach(() => vi.unstubAllGlobals());

const amount = { currency_code: 'EUR', value: '10.50' };
const shipping = {
  name: { full_name: 'Erika Muster' },
  address: { address_line_1: 'Musterstrasse 1', admin_area_2: 'Berlin', postal_code: '10115', country_code: 'DE' },
};
// An order as PayPal returns it after the capture, with everything it knows about the buyer
const buyerOrder = {
  id: 'ORDER1',
  status: 'COMPLETED',
  intent: 'AUTHORIZE',
  payer: {
    name: { given_name: 'Erika', surname: 'Muster' },
    email_address: 'erika@example.com',
    payer_id: 'QYR5Z8XDVJNXQ',
    address: { country_code: 'DE' },
  },
  payment_source: { paypal: { email_address: 'erika@example.com', account_id: 'QYR5Z8XDVJNXQ' } },
  purchase_units: [
    {
      reference_id: 'default',
      custom_id: 'payses_1',
      amount,
      shipping,
      payments: {
        authorizations: [{ id: 'AUTH1', status: 'CAPTURED' }],
        captures: [{ id: 'CAP1', status: 'COMPLETED' }],
      },
    },
    { reference_id: 'second', custom_id: 'payses_1', amount },
  ],
};

const retrieve = async (retrieve_fields?: string[]) => {
  mockPayPal({ 'GET /v2/checkout/orders/ORDER1': { body: buyerOrder } });
  const { service } = createService({ retrieve_fields });
  return (await service.retrievePayment({ data: sessionData() })).data;
};

const ownFields = {
  session_id: 'payses_1',
  paypal_order_id: 'ORDER1',
  intent: 'AUTHORIZE',
  currency_code: 'EUR',
  amount: '10.50',
  status: 'COMPLETED',
  authorization_id: 'AUTH1',
  capture_id: 'CAP1',
};

describe('retrievePayment', () => {
  it('returns only the plugin payment data read from the live order, no buyer data', async () => {
    expect(await retrieve()).toEqual(ownFields);
  });

  it('adds exactly the selected parts of the order under paypal_order', async () => {
    expect(await retrieve(['payer.email_address', 'payer.name.given_name', 'payment_source'])).toEqual({
      ...ownFields,
      paypal_order: {
        payer: { email_address: 'erika@example.com', name: { given_name: 'Erika' } },
        payment_source: buyerOrder.payment_source,
      },
    });
  });

  it('applies a path through an array to each element and keeps their positions', async () => {
    const data = await retrieve(['purchase_units.shipping', 'purchase_units.reference_id']);

    expect(data?.['paypal_order']).toEqual({
      purchase_units: [{ reference_id: 'default', shipping }, { reference_id: 'second' }],
    });
  });

  it.each([[['payer.name.surname', 'payer.name']], [['payer.name', 'payer.name.surname']]])(
    'keeps a whole part selected when a deeper path of it is selected too: %j',
    async (paths) => {
      const data = await retrieve(paths);

      expect(data?.['paypal_order']).toEqual({ payer: { name: buyerOrder.payer.name } });
    },
  );

  it('yields nothing for paths the order does not have, and no paypal_order when none matches', async () => {
    expect(await retrieve(['payer.phone', 'unknown', 'payer.email_address.domain'])).toEqual(ownFields);
    expect((await retrieve(['purchase_units.shipping.method', 'payer.phone']))?.['paypal_order']).toBeUndefined();
  });

  it('cannot overwrite the plugin fields with a selected part named like one', async () => {
    expect(await retrieve(['status', 'id'])).toEqual({
      ...ownFields,
      paypal_order: { status: 'COMPLETED', id: 'ORDER1' },
    });
  });
});

describe('validateOptions retrieve_fields', () => {
  const valid = { client_id: 'id', client_secret: 'secret', webhook_id: 'WH1' };
  const message =
    'PayPal option "retrieve_fields" must be a list of dot paths into the PayPal order, such as "payer.email_address"';

  it.each([undefined, [], ['payer.email_address', 'purchase_units.shipping', 'payment_source', 'a1.b_2']])(
    'accepts %j',
    (retrieve_fields) => {
      expect(() => PayPalProviderService.validateOptions({ ...valid, retrieve_fields })).not.toThrow();
    },
  );

  it('refuses a value that is not a list', () => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, retrieve_fields: 'payer.email_address' })).toThrow(
      expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message }),
    );
  });

  it.each([
    [[5], 'number'],
    [[''], '""'],
    [['payer..name'], '"payer..name"'],
    [['.payer'], '".payer"'],
    [['payer.'], '"payer."'],
    [['Payer'], '"Payer"'],
    [['payer[0]'], '"payer[0]"'],
    [['purchase_units.*'], '"purchase_units.*"'],
    [['payer name'], '"payer name"'],
    [['__proto__'], '"__proto__"'],
    [['payer.__proto__.polluted'], '"payer.__proto__.polluted"'],
    [['constructor'], '"constructor"'],
    [['payer.constructor.prototype'], '"payer.constructor.prototype"'],
    [['prototype'], '"prototype"'],
    [['payer.email_address', 'Payer.name', 'x y'], '"Payer.name"'],
    [[null], 'object'],
    [[undefined], 'undefined'],
    [['A'.repeat(100)], `${JSON.stringify('A'.repeat(100)).slice(0, 60)}…`],
  ])('refuses %j and names the entry', (retrieve_fields, entry) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, retrieve_fields })).toThrow(
      expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message: `${message}; invalid entry: ${entry}` }),
    );
  });
});
