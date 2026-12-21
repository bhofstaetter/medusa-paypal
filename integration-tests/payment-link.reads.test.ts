import type {
  EventBusTypes,
  IEventBusModuleService,
  IPaymentModuleService,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import {
  createPaymentLinkWorkflow,
  paymentLinkCompletionErrorOf,
  paymentLinkViewOf,
  startPaymentLinkPayPalSessionWorkflow,
} from '../.medusa/server/src/workflows/payment-links';
import {
  findCollectionByToken,
  findOpenCollectionOfOrder,
} from '../.medusa/server/src/workflows/payment-links/lib/collections';
import { PAYPAL_ORDER_ID, PAYPAL_PROVIDER_ID, eventually, fakePayPal, first, seedStore } from './helpers';
import { apiOf, medusaErrorBody } from './http';
import { orderWithOpenCollection, sessionOf } from './payment-link-order';

const AMOUNT = 25.5;
const SETTLED_EVENT = 'test.settled';

function recordedQueryOf(query: Pick<RemoteQueryFunction, 'graph'>) {
  const requests: unknown[] = [];
  const recorded = new Proxy(query, {
    get: (target, name): unknown =>
      name === 'graph'
        ? (request: Parameters<RemoteQueryFunction['graph']>[0]) => {
            requests.push(request);
            return target.graph(request);
          }
        : Reflect.get(target, name),
  });
  return { query: recorded, requests };
}

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    const recordedQuery = () => recordedQueryOf(getContainer().resolve(ContainerRegistrationKeys.QUERY));

    async function issuedLink() {
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      const { result } = await createPaymentLinkWorkflow(getContainer()).run({ input: { order_id: orderId } });
      return { orderId, collectionId, token: result.token };
    }

    async function linkWithPayPalSession() {
      const paypal = fakePayPal();
      const link = await issuedLink();
      const access = { payment_collection_id: link.collectionId, token: link.token };
      await startPaymentLinkPayPalSessionWorkflow(getContainer()).run({ input: access });
      const payment = getContainer().resolve<IPaymentModuleService>(Modules.PAYMENT);
      const session = first(await payment.listPaymentSessions({ payment_collection_id: link.collectionId }));
      const storedCollection = {
        id: link.collectionId,
        status: 'not_paid',
        amount: AMOUNT,
        currency_code: 'eur',
        metadata: { payment_link_token: link.token },
        payment_sessions: [
          {
            id: session.id,
            provider_id: PAYPAL_PROVIDER_ID,
            status: 'pending',
            amount: AMOUNT,
            currency_code: 'eur',
            data: session.data,
          },
        ],
      };
      return { ...link, access, paypal, session, storedCollection };
    }

    function emittedAlerts(collectionId: string) {
      const bus = getContainer().resolve<IEventBusModuleService>(Modules.EVENT_BUS);
      const emitted: Pick<EventBusTypes.Event, 'name' | 'data'>[] = [];
      for (const name of ['paypal.alert', SETTLED_EVENT]) {
        bus.subscribe(name, (event) => Promise.resolve(void emitted.push({ name: event.name, data: event.data })), {
          subscriberId: `test-${name}-${collectionId}`,
        });
      }
      return async () => {
        await bus.emit({ name: SETTLED_EVENT, data: {} });
        await eventually(() => Promise.resolve(emitted.some(({ name }) => name === SETTLED_EVENT) || undefined));
        return emitted.filter(({ name }) => name !== SETTLED_EVENT);
      };
    }

    it('reads the order with the session fields of its payment collections', async () => {
      const { orderId, storedCollection } = await linkWithPayPalSession();
      const { query, requests } = recordedQuery();

      const collection = await findOpenCollectionOfOrder(query, orderId);

      expect(collection).toMatchObject(storedCollection);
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
          filters: { id: orderId },
        },
      ]);
    });

    it('reads the link of the collection with its session fields', async () => {
      const { orderId, collectionId, token, storedCollection } = await linkWithPayPalSession();
      const { query, requests } = recordedQuery();

      const link = await findCollectionByToken(query, collectionId, token);

      expect(link).toMatchObject({ collection: storedCollection, orderId, status: 'open' });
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
          filters: { id: collectionId },
        },
      ]);
    });

    it('shows the order number, the amount to pay and the items, whose totals Medusa computes only when the order total is queried too', async () => {
      const { orderId, collectionId, token } = await issuedLink();
      const order = await getContainer()
        .resolve(Modules.ORDER)
        .retrieveOrder(orderId, { relations: ['items'] });
      const { query, requests } = recordedQuery();

      const view = await paymentLinkViewOf(query, collectionId, token);

      expect(order.display_id).toEqual(expect.any(Number));
      expect({ view, order_request: requests[1] }).toEqual({
        view: {
          order_display_id: order.display_id,
          currency_code: 'eur',
          amount: AMOUNT,
          status: 'open',
          items: [{ id: order.items?.[0]?.id, title: 'Ofen', quantity: 1, total: AMOUNT }],
        },
        order_request: {
          entity: 'order',
          fields: ['display_id', 'currency_code', 'total', 'items.id', 'items.title', 'items.quantity', 'items.total'],
          filters: { id: orderId },
        },
      });
    });

    it('asks for a new payment and alerts payment-link-declined with order, collection, session and PayPal order', async () => {
      const { headers } = await seedStore(getContainer());
      const { orderId, collectionId, token, paypal, session } = await linkWithPayPalSession();
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('DECLINED');
      const alerts = emittedAlerts(collectionId);

      const declined = await api.post(
        `/store/payment-links/${collectionId}/complete`,
        { token },
        { headers, validateStatus: () => true },
      );

      const { type, message } = medusaErrorBody.parse(declined.data);
      expect([declined.status, type, message]).toEqual([
        422,
        MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
        'PayPal declined the payment; start a new payment',
      ]);
      expect(await alerts()).toEqual([
        {
          name: 'paypal.alert',
          data: {
            kind: 'payment-link-declined',
            reference: session.id,
            ids: {
              order_id: orderId,
              payment_collection_id: collectionId,
              session_id: session.id,
              paypal_order_id: PAYPAL_ORDER_ID,
            },
            amount: { currency_code: 'EUR', value: '25.50' },
          },
        },
      ]);
    });

    it('sends no alert when the declined session belongs to another provider', async () => {
      const { collectionId, token } = await issuedLink();
      await sessionOf(getContainer(), collectionId, {
        provider_id: 'pp_system_default',
        status: PaymentSessionStatus.ERROR,
        amount: AMOUNT,
      });
      const notAuthorized = new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        'Session was not authorized with the provider.',
      );
      const alerts = emittedAlerts(collectionId);

      const error = await paymentLinkCompletionErrorOf(
        getContainer(),
        { payment_collection_id: collectionId, token },
        notAuthorized,
      );

      expect(error).toBe(notAuthorized);
      expect(await alerts()).toEqual([]);
    });
  },
});
