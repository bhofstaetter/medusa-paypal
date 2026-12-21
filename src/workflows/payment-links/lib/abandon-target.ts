import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { CHECK_LIMITS } from '../../../providers/paypal/call-budgets';
import { PayPalApiError, pathId } from '../../../providers/paypal/client';
import type { PayPalClient, PayPalOrder } from '../../../providers/paypal/client';
import { QueriedMoney } from '../../../shared/queried-money';
import { AbandonableCollectionRow, lostAuthorizationRefusalOf, stuckPaymentOf } from './abandon';
import { findOpenCollectionOfOrderIfAny } from './collections';
import { paymentLinkRefusal } from './conflict';
import { Metadata } from './query-schemas';
import { isPaymentLinkCollection } from './token';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const NOTHING_CHANGED = 'Nothing was changed.';

const COLLECTION_FIELDS = [
  'id',
  'status',
  'amount',
  'currency_code',
  'metadata',
  'cart.id',
  'payments.id',
  'payments.provider_id',
  'payments.captured_at',
  'payments.canceled_at',
  'payments.data',
];

export const PAYPAL_CHECK_LIMITS = CHECK_LIMITS;

type PayPal = Pick<PayPalClient, 'request'>;

const OrderSummary = z
  .object({ summary: z.object({ pending_difference: QueriedMoney.nullish() }).nullish() })
  .optional();

const CollectionWithOrder = AbandonableCollectionRow.extend({
  order: z.object({ id: z.string(), canceled_at: z.unknown().optional() }).nullish(),
}).optional();

const OrderWithCollections = z
  .object({
    payment_collections: z
      .array(z.object({ id: z.string().nullish(), status: z.string().nullish(), metadata: Metadata }).nullable())
      .nullish(),
  })
  .optional();

async function freshPayPalOrderOf(client: PayPal | undefined, paypalOrderId: string): Promise<PayPalOrder> {
  if (!client) {
    throw paymentLinkRefusal(`PayPal is not set up, the payment cannot be checked. ${NOTHING_CHANGED}`);
  }
  try {
    return await client.request<PayPalOrder>(
      'get order',
      'GET',
      `/v2/checkout/orders/${pathId('order', paypalOrderId)}`,
    );
  } catch (error) {
    const unknown = error instanceof PayPalApiError && error.httpStatus === 404;
    throw paymentLinkRefusal(
      unknown
        ? `PayPal no longer knows the order of the payment. ${NOTHING_CHANGED}`
        : `PayPal did not answer the check. Please try again later. ${NOTHING_CHANGED}`,
    );
  }
}

// Like createOrUpdateOrderPaymentCollectionWorkflow: open amount from summary, if total is queried, otherwise uncalculated
async function pendingAmountOf(query: Query, orderId: string): Promise<number> {
  const { data } = await query.graph({ entity: 'order', fields: ['id', 'total', 'summary'], filters: { id: orderId } });
  const pending = OrderSummary.parse(data[0])?.summary?.pending_difference;
  if (pending === undefined || pending === null) {
    throw paymentLinkRefusal(`The open amount of the order cannot be read. ${NOTHING_CHANGED}`);
  }
  return Number(MathBN.convert(pending).toString());
}

export async function abandonTargetOf(query: Query, paypal: PayPal | undefined, paymentCollectionId: string) {
  const { data } = await query.graph({
    entity: 'payment_collection',
    fields: [...COLLECTION_FIELDS, 'order.id', 'order.canceled_at'],
    filters: { id: paymentCollectionId },
  });
  const collection = CollectionWithOrder.parse(data[0]);
  const order = collection?.order;
  if (!collection || !order) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, 'Payment link not found');
  }
  const stuck = stuckPaymentOf(collection, (order.canceled_at ?? null) !== null);
  const refusal = lostAuthorizationRefusalOf(await freshPayPalOrderOf(paypal, stuck.paypal_order_id), new Date());
  if (refusal) {
    throw paymentLinkRefusal(`${refusal} ${NOTHING_CHANGED}`);
  }
  const pending = await pendingAmountOf(query, order.id);
  return {
    ...stuck,
    order_id: order.id,
    payment_collection_id: collection.id,
    amount: Number(MathBN.convert(collection.amount).toString()),
    replacement_amount: pending,
    currency_code: collection.currency_code,
    needs_replacement: pending > 0 && (await findOpenCollectionOfOrderIfAny(query, order.id)) === undefined,
  };
}

export async function stuckPaymentLinkOfOrder(query: Query, paypal: PayPal | undefined, orderId: string) {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['id', 'payment_collections.id', 'payment_collections.status', 'payment_collections.metadata'],
    filters: { id: orderId },
  });
  const candidates = (OrderWithCollections.parse(data[0])?.payment_collections ?? []).filter(
    (collection) => collection?.status === 'authorized' && isPaymentLinkCollection(collection.metadata),
  );
  const stuck = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        const { payment_collection_id, amount, currency_code } = await abandonTargetOf(
          query,
          paypal,
          candidate?.id ?? '',
        );
        return { payment_collection_id, amount, currency_code };
      } catch (error) {
        if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) {
          return null;
        }
        throw error;
      }
    }),
  );
  return stuck.find(Boolean) ?? null;
}
