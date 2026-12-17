import type { RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';

import { PayPalApiError, PayPalClient, pathId } from '../../../providers/paypal/client';
import type { PayPalOrder } from '../../../providers/paypal/client';
import { lostAuthorizationRefusalOf, stuckPaymentOf } from './abandon';
import type { AbandonableCollection } from './abandon';
import { findOpenCollectionOfOrderIfAny } from './collections';
import { paymentLinkRefusal } from './conflict';
import { isPaymentLinkCollection } from './token';

type Query = Pick<RemoteQueryFunction, 'graph'>;

const PAYPAL_CHECK_LIMITS = { timeoutMs: 5000, retries: 0 };
const NOTHING_CHANGED = 'Es wurde nichts geändert.';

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

// Der Client behält sein Token über Aufrufe hinweg (wie heldPaymentClient in api/middlewares.ts)
let paypalClient: PayPalClient | undefined;

async function freshPayPalOrderOf(paypalOrderId: string): Promise<PayPalOrder> {
  const {
    PAYPAL_CLIENT_ID: clientId,
    PAYPAL_CLIENT_SECRET: clientSecret,
    PAYPAL_ENVIRONMENT: environment,
  } = process.env;
  if (!clientId || !clientSecret) {
    throw paymentLinkRefusal(
      `PayPal ist nicht eingerichtet, die Zahlung kann nicht geprüft werden. ${NOTHING_CHANGED}`,
    );
  }
  const client = (paypalClient ??= new PayPalClient(
    clientId,
    clientSecret,
    environment === 'production' ? 'production' : 'sandbox',
    PAYPAL_CHECK_LIMITS,
  ));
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
        ? `PayPal kennt die Order der Zahlung nicht mehr. ${NOTHING_CHANGED}`
        : `PayPal hat die Prüfung nicht beantwortet. Bitte später erneut versuchen. ${NOTHING_CHANGED}`,
    );
  }
}

// Wie createOrUpdateOrderPaymentCollectionWorkflow: offener Betrag aus summary, mit total abgefragt, sonst ungerechnet
export async function pendingAmountOf(query: Query, orderId: string): Promise<number> {
  const { data } = await query.graph({ entity: 'order', fields: ['id', 'total', 'summary'], filters: { id: orderId } });
  const pending = data[0]?.summary?.pending_difference;
  if (pending === undefined || pending === null) {
    throw paymentLinkRefusal(`Der offene Betrag der Bestellung ist nicht lesbar. ${NOTHING_CHANGED}`);
  }
  return pending;
}

export async function abandonTargetOf(query: Query, paymentCollectionId: string) {
  const { data } = await query.graph({
    entity: 'order_payment_collection',
    fields: ['order_id', 'order.canceled_at', ...COLLECTION_FIELDS.map((field) => `payment_collection.${field}`)],
    filters: { payment_collection_id: paymentCollectionId },
  });
  const link = data[0];
  const collection: AbandonableCollection | undefined = link?.payment_collection ?? undefined;
  if (!link || !collection) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, 'Payment link not found');
  }
  const stuck = stuckPaymentOf(collection, link.order?.canceled_at != null);
  const refusal = lostAuthorizationRefusalOf(await freshPayPalOrderOf(stuck.paypal_order_id), new Date());
  if (refusal) {
    throw paymentLinkRefusal(`${refusal} ${NOTHING_CHANGED}`);
  }
  const pending = await pendingAmountOf(query, link.order_id);
  return {
    ...stuck,
    order_id: link.order_id,
    payment_collection_id: collection.id,
    amount: Number(MathBN.convert(collection.amount).toString()),
    replacement_amount: pending,
    currency_code: collection.currency_code,
    needs_replacement: pending > 0 && (await findOpenCollectionOfOrderIfAny(query, link.order_id)) === undefined,
  };
}

export async function stuckPaymentLinkOfOrder(query: Query, orderId: string) {
  const { data } = await query.graph({
    entity: 'order',
    fields: ['id', 'payment_collections.id', 'payment_collections.status', 'payment_collections.metadata'],
    filters: { id: orderId },
  });
  const candidates = (data[0]?.payment_collections ?? []).filter(
    (collection: { status: string; metadata?: Record<string, unknown> | null } | null) =>
      collection?.status === 'authorized' && isPaymentLinkCollection(collection.metadata),
  );
  const stuck = await Promise.all(
    candidates.map(async (candidate: { id: string } | null) => {
      try {
        const { payment_collection_id, amount, currency_code } = await abandonTargetOf(query, candidate?.id ?? '');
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
