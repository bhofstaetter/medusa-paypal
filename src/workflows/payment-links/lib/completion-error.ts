import type { MedusaContainer, PaymentSessionDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, PaymentSessionStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { PAYPAL_PROVIDER_ID, emitPayPalAlert } from '../../paypal-checkout';
import { findCollectionByToken, notOpenForPaymentConflictOf } from './collections';

type Link = Awaited<ReturnType<typeof findCollectionByToken>>;

type LinkAccess = { payment_collection_id: string; token: unknown };

const DeclinedSession = z.object({ status: z.literal(PaymentSessionStatus.ERROR) });

const DeclinedSessionRow = z.object({ id: z.string(), data: z.record(z.string(), z.unknown()) }) satisfies z.ZodType<
  Pick<PaymentSessionDTO, 'id' | 'data'>
>;

async function declinedSessionOf(query: Pick<RemoteQueryFunction, 'graph'>, collectionId: string) {
  const { data } = await query.graph({
    entity: 'payment_session',
    fields: ['id', 'status', 'data'],
    filters: { payment_collection_id: collectionId, provider_id: PAYPAL_PROVIDER_ID },
  });
  const declined = z
    .array(z.unknown())
    .parse(data)
    .find((session) => DeclinedSession.safeParse(session).success);
  return declined === undefined ? undefined : DeclinedSessionRow.parse(declined);
}

async function declinedAnswerOf(container: MedusaContainer, link: Link) {
  const session = await declinedSessionOf(container.resolve(ContainerRegistrationKeys.QUERY), link.collection.id);
  if (!session) {
    return undefined;
  }
  const { data } = session;
  await emitPayPalAlert(container, {
    kind: 'payment-link-declined',
    reference: session.id,
    ids: {
      order_id: link.orderId,
      payment_collection_id: link.collection.id,
      session_id: session.id,
      paypal_order_id: typeof data['paypal_order_id'] === 'string' ? data['paypal_order_id'] : undefined,
    },
    amount: {
      currency_code: typeof data['currency_code'] === 'string' ? data['currency_code'] : undefined,
      value: typeof data['amount'] === 'string' ? data['amount'] : undefined,
    },
  });
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    'PayPal declined the payment; start a new payment',
  );
}

export async function paymentLinkCompletionErrorOf(
  container: MedusaContainer,
  access: LinkAccess,
  error: unknown,
): Promise<unknown> {
  const link = await findCollectionByToken(
    container.resolve(ContainerRegistrationKeys.QUERY),
    access.payment_collection_id,
    access.token,
  ).catch(() => undefined);
  const closed = link && notOpenForPaymentConflictOf(link.status);
  if (closed) {
    return closed;
  }
  const notAuthorized = MedusaError.isMedusaError(error) && error.type === MedusaError.Types.NOT_ALLOWED;
  return (notAuthorized && link && (await declinedAnswerOf(container, link))) || error;
}
