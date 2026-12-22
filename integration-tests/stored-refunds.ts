import type {
  CreateRefundDTO,
  EventBusTypes,
  IEventBusModuleService,
  MedusaContainer,
  RefundDTO,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { onTestFinished } from 'vitest';

import { refundOf } from '../src/providers/paypal/_testing';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  paymentOfCart,
  startPayPalSession,
} from './helpers';
import type { Store } from './helpers';
import { orderBody } from './http';
import type { Api } from './http';

const EVENTS_SETTLE_MS = 1000;
const ROW_EVENT_OF_A_MEDUSA_MODULE = /^[\w-]+\.[\w-]+\.(?:created|updated|deleted|restored)$/;

type Event = Pick<EventBusTypes.Event, 'name' | 'data'>;

export async function capturedPayPalOrder(api: Api, store: Store, container: MedusaContainer) {
  const paypal = fakePayPal();
  const cartId = await createCart(api, store);
  const session = await startPayPalSession(api, store, cartId);
  paypal.state.status = 'APPROVED';
  paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
  const placed = await completeCart(api, store, cartId);
  paypal.routes['POST /v2/payments/captures/CAP1/refund'] = paypal.refundAnswerWithOwnId;
  return {
    paypal,
    cartId,
    sessionId: session.id,
    orderId: orderBody.parse(placed.data).order.id,
    payment: await paymentOfCart(container, cartId),
  };
}

export type PayPalRefund = ReturnType<typeof refundOf>;

export function refundAt(id: string, value: string, status = 'COMPLETED'): PayPalRefund {
  const { custom_id: _medusaMarker, ...madeInPayPal } = refundOf(status);
  return { ...madeInPayPal, id, amount: { currency_code: 'EUR', value } };
}

const storedRefunds = z.array(
  z.object({
    refunds: z.array(
      z.object({
        id: z.string(),
        payment_id: z.string(),
        amount: z.number(),
        idempotency_key: z.string().nullable(),
        created_by: z.string().nullable(),
        note: z.string().nullable(),
      }) satisfies z.ZodType<
        Pick<RefundDTO, 'id' | 'amount' | 'idempotency_key' | 'note'> &
          Pick<CreateRefundDTO, 'payment_id'> & { created_by: RefundDTO['created_by'] | null }
      >,
    ),
  }),
);

export async function refundsOfPayment(container: MedusaContainer, paymentId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'payment',
    fields: [
      'refunds.id',
      'refunds.payment_id',
      'refunds.amount',
      'refunds.idempotency_key',
      'refunds.created_by',
      'refunds.note',
    ],
    filters: { id: paymentId },
  });
  return storedRefunds.parse(data).flatMap(({ refunds }) => refunds);
}

export function eventsBesidesRowEventsFromNow(container: MedusaContainer) {
  const events: Event[] = [];
  const eventBus = container.resolve<IEventBusModuleService>(Modules.EVENT_BUS);
  const subscriber = ({ name, data }: Event) => {
    if (!ROW_EVENT_OF_A_MEDUSA_MODULE.test(name)) events.push({ name, data });
    return Promise.resolve();
  };
  const context = { subscriberId: 'test-every-event' };
  eventBus.subscribe('*', subscriber, context);
  onTestFinished(() => void eventBus.unsubscribe('*', subscriber, context));
  return async function settledEvents(expected: number) {
    await eventually(() => Promise.resolve(events.length >= expected ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, EVENTS_SETTLE_MS));
    return events;
  };
}
