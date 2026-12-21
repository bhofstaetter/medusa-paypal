import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import {
  assertOpenForPayment,
  findCollectionByToken,
  findOpenCollectionOfOrder,
  paymentLinkOfCollection,
  paymentLinkViewOf,
} from '../lib/collections';
import { PAYMENT_LINK_TOKEN_KEY } from '../lib/token';

type Graph = { entity: string; fields: string[]; filters: Record<string, unknown> };
type Rows = Record<string, unknown[]>;

function queryOf(rows: Rows) {
  const requests: Graph[] = [];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only graph, which the functions use
  const query = {
    graph: (request: Graph) => {
      requests.push(request);
      return Promise.resolve({ data: rows[request.entity] ?? [] });
    },
  } as unknown as Pick<RemoteQueryFunction, 'graph'>;
  return { query, requests };
}

const collectionOf = (overrides: Record<string, unknown> = {}) => ({
  id: 'paycol_1',
  status: 'not_paid',
  amount: 25.5,
  currency_code: 'eur',
  metadata: { [PAYMENT_LINK_TOKEN_KEY]: 'tok' },
  payment_sessions: [],
  ...overrides,
});
const linkOf = (collection: object) => ({ ...collection, order: { id: 'order_1' } });

const findOpen = (collections: unknown[]) =>
  findOpenCollectionOfOrder(queryOf({ order: [{ id: 'order_1', payment_collections: collections }] }).query, 'order_1');

const findByToken = (rows: unknown[], token: unknown = 'tok') =>
  findCollectionByToken(queryOf({ payment_collection: rows }).query, 'paycol_1', token);

describe('findOpenCollectionOfOrder', () => {
  it('returns the first open collection with an amount to pay', async () => {
    const open = collectionOf({ id: 'paycol_open' });
    const paid = collectionOf({ id: 'paycol_paid', status: 'completed' });
    const empty = collectionOf({ id: 'paycol_empty', amount: 0 });

    await expect(findOpen([null, paid, empty, open, collectionOf({ id: 'paycol_later' })])).resolves.toBe(open);
  });

  it('passes over a collection without status or amount', async () => {
    const open = collectionOf({ id: 'paycol_open' });

    await expect(findOpen([{ id: 'paycol_foreign' }, open])).resolves.toBe(open);
  });

  it('accepts a collection that is awaiting payment', async () => {
    await expect(findOpen([collectionOf({ status: 'awaiting' })])).resolves.toMatchObject({ id: 'paycol_1' });
  });

  it.each([
    ['without collections', []],
    ['with a paid collection', [collectionOf({ status: 'completed' })]],
    ['with a canceled collection', [collectionOf({ status: 'canceled' })]],
    ['with an open collection of zero amount', [collectionOf({ amount: 0 })]],
    ['with only empty entries', [null]],
  ])('rejects an order %s', async (_name, collections) => {
    await expect(findOpen(collections)).rejects.toThrow('Order order_1 has no open payment collection');
  });

  it('rejects a draft order with an open collection, as Medusa unlinks it without a lock or a look at PayPal when the draft is deleted', async () => {
    const draft = { id: 'order_1', is_draft_order: true, payment_collections: [collectionOf()] };

    await expect(findOpenCollectionOfOrder(queryOf({ order: [draft] }).query, 'order_1')).rejects.toThrow(
      'Order order_1 has no open payment collection',
    );
  });

  it('rejects an unknown order', async () => {
    await expect(findOpenCollectionOfOrder(queryOf({}).query, 'order_1')).rejects.toThrow(
      'Order order_1 has no open payment collection',
    );
  });

  it('reads the order with the session fields of its payment collections', async () => {
    const { query, requests } = queryOf({ order: [{ id: 'order_1', payment_collections: [collectionOf()] }] });

    await findOpenCollectionOfOrder(query, 'order_1');

    expect(requests).toEqual([
      {
        entity: 'order',
        fields: [
          'id',
          'is_draft_order',
          'payment_collections.id',
          'payment_collections.status',
          'payment_collections.amount',
          'payment_collections.currency_code',
          'payment_collections.metadata',
          'payment_collections.payment_sessions.id',
          'payment_collections.payment_sessions.provider_id',
          'payment_collections.payment_sessions.status',
          'payment_collections.payment_sessions.amount',
          'payment_collections.payment_sessions.currency_code',
          'payment_collections.payment_sessions.data',
        ],
        filters: { id: 'order_1' },
      },
    ]);
  });

  it('rejects an order without payment collection list', async () => {
    await expect(findOpenCollectionOfOrder(queryOf({ order: [{ id: 'order_1' }] }).query, 'order_1')).rejects.toThrow(
      /no open payment collection/,
    );
  });
});

describe('findCollectionByToken', () => {
  it('returns the collection, its order and the status for the right token', async () => {
    const collection = linkOf(collectionOf());

    await expect(findByToken([collection])).resolves.toEqual({
      collection,
      orderId: 'order_1',
      status: 'open',
    });
  });

  it('reports a paid collection as paid', async () => {
    await expect(findByToken([linkOf(collectionOf({ status: 'completed' }))])).resolves.toMatchObject({
      status: 'paid',
    });
  });

  it.each([
    ['an unknown collection', []],
    ['a collection without order', [collectionOf({ order: null })]],
    ['a collection of a draft order', [collectionOf({ order: { id: 'order_1', is_draft_order: true } })]],
    ['a canceled collection', [linkOf(collectionOf({ status: 'canceled' }))]],
    ['a collection without token', [linkOf(collectionOf({ metadata: null }))]],
    ['a collection with another token', [linkOf(collectionOf({ metadata: { [PAYMENT_LINK_TOKEN_KEY]: 'other' } }))]],
  ])('answers %s as not found', async (_name, rows) => {
    await expect(findByToken(rows)).rejects.toMatchObject({
      type: MedusaError.Types.NOT_FOUND,
      message: 'Payment link not found',
    });
  });

  it('answers a wrong token as not found even for an open collection', async () => {
    await expect(findByToken([linkOf(collectionOf())], 'wrong')).rejects.toMatchObject({
      type: MedusaError.Types.NOT_FOUND,
    });
  });

  it('reads the link of the collection with its session fields', async () => {
    const { query, requests } = queryOf({ payment_collection: [linkOf(collectionOf())] });

    await findCollectionByToken(query, 'paycol_1', 'tok');

    expect(requests).toEqual([
      {
        entity: 'payment_collection',
        fields: [
          'id',
          'status',
          'amount',
          'currency_code',
          'metadata',
          'payment_sessions.id',
          'payment_sessions.provider_id',
          'payment_sessions.status',
          'payment_sessions.amount',
          'payment_sessions.currency_code',
          'payment_sessions.data',
          'order.id',
          'order.is_draft_order',
        ],
        filters: { id: 'paycol_1' },
      },
    ]);
  });
});

describe('assertOpenForPayment', () => {
  it('accepts an open link', () => {
    expect(() => assertOpenForPayment('open')).not.toThrow();
  });

  it('rejects a paid link', () => {
    expect(() => assertOpenForPayment('paid')).toThrow('This payment link is not open for payment');
  });

  it('tells a partially paid link apart from a paid one', () => {
    expect(() => assertOpenForPayment('partially_paid')).toThrow('This payment link is partially paid');
  });
});

describe('paymentLinkOfCollection', () => {
  it('builds the link from the token stored at the collection', async () => {
    const { query, requests } = queryOf({ payment_collection: [collectionOf()] });

    const link = await paymentLinkOfCollection(query, 'paycol_1', 'https://shop.example/');

    expect({ link, requests }).toEqual({
      link: { url: 'https://shop.example/pay/paycol_1#token=tok', amount: 25.5 },
      requests: [{ entity: 'payment_collection', fields: ['metadata', 'amount'], filters: { id: 'paycol_1' } }],
    });
  });

  it.each([
    ['an unknown collection', []],
    ['a collection without token', [collectionOf({ metadata: null })]],
    ['a collection with an empty token', [collectionOf({ metadata: { [PAYMENT_LINK_TOKEN_KEY]: '' } })]],
    ['a collection with a non-text token', [collectionOf({ metadata: { [PAYMENT_LINK_TOKEN_KEY]: 5 } })]],
  ])('answers %s as not found', async (_name, collections) => {
    await expect(
      paymentLinkOfCollection(queryOf({ payment_collection: collections }).query, 'paycol_1', 'https://shop.example'),
    ).rejects.toMatchObject({ type: MedusaError.Types.NOT_FOUND, message: 'Payment link not found' });
  });

  it('rejects a missing storefront URL', async () => {
    await expect(
      paymentLinkOfCollection(queryOf({ payment_collection: [collectionOf()] }).query, 'paycol_1', undefined),
    ).rejects.toThrow('STOREFRONT_URL must be an absolute http(s) URL');
  });
});

const rows = (order: unknown): Rows => ({
  payment_collection: [linkOf(collectionOf())],
  order: order === undefined ? [] : [order],
});

describe('paymentLinkViewOf', () => {
  it('shows the order number, the amount to pay and the items, whose totals Medusa computes only when the order total is queried too', async () => {
    const order = { display_id: 7, items: [{ id: 'ordli_1', title: 'Ofen', quantity: 1, total: 25.5 }] };
    const { query, requests } = queryOf(rows(order));

    const view = await paymentLinkViewOf(query, 'paycol_1', 'tok');

    expect({ view, order_request: requests[1] }).toEqual({
      view: {
        order_display_id: 7,
        currency_code: 'eur',
        amount: 25.5,
        status: 'open',
        items: [{ id: 'ordli_1', title: 'Ofen', quantity: 1, total: 25.5 }],
      },
      order_request: {
        entity: 'order',
        fields: ['display_id', 'currency_code', 'total', 'items.id', 'items.title', 'items.quantity', 'items.total'],
        filters: { id: 'order_1' },
      },
    });
  });

  it('shows no items for an order that cannot be read', async () => {
    const view = await paymentLinkViewOf(queryOf(rows(undefined)).query, 'paycol_1', 'tok');

    expect(view).toEqual({
      order_display_id: undefined,
      currency_code: 'eur',
      amount: 25.5,
      status: 'open',
      items: [],
    });
  });

  it('shows no items for an order without items', async () => {
    const view = await paymentLinkViewOf(queryOf(rows({ display_id: 7 })).query, 'paycol_1', 'tok');

    expect(view.items).toEqual([]);
  });

  it('refuses a wrong token', async () => {
    await expect(paymentLinkViewOf(queryOf(rows({})).query, 'paycol_1', 'wrong')).rejects.toThrow(
      'Payment link not found',
    );
  });
});
