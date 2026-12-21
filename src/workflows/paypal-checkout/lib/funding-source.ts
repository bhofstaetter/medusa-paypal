import type {
  ILockingModule,
  IPaymentModuleService,
  Logger,
  PaymentSessionDTO,
  RemoteQueryFunction,
} from '@medusajs/framework/types';
import { z } from '@medusajs/framework/zod';

import { errorMessageOf } from '../../../providers/paypal/client';
import type { QueriedRow } from '../../../shared/queried-money';
import { executeLocked } from './execute-locked';
import { PaymentSession } from './payment-matches-cart';
import { PAYPAL_PROVIDER_ID } from './provider';

const SessionToUpdate = PaymentSession.extend({ status: z.string() }) satisfies z.ZodType<
  QueriedRow<Pick<PaymentSessionDTO, 'status'>>
>;
const CartSessionsToUpdate = z
  .object({
    payment_collection: z.object({ payment_sessions: z.array(SessionToUpdate.nullable()).nullish() }).nullish(),
  })
  .optional();

type Session = z.infer<typeof SessionToUpdate>;

type Deps = { payment: IPaymentModuleService; logger: Pick<Logger, 'warn'> };

// Funding source ids of the PayPal JS SDK (paypal, card, sepa, paylater, ...). Client input: shown to staff, never used for a decision
const FUNDING_SOURCE = /^[a-z0-9]{1,20}$/;
const LOCK_TIMEOUT_SECONDS = 30;

function fundingSourceOf(body: unknown): string | undefined {
  const value: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'paypal_funding_source') : undefined;
  return typeof value === 'string' && FUNDING_SOURCE.test(value) ? value : undefined;
}

async function record(deps: Deps, sessions: (Session | null)[] | null | undefined, fundingSource: string) {
  const session = sessions?.find((candidate) => candidate?.provider_id === PAYPAL_PROVIDER_ID);
  if (session?.status !== 'pending') {
    return;
  }
  try {
    // With the session's own amount the provider answers from the stored data and asks PayPal nothing
    await deps.payment.updatePaymentSession({
      id: session.id,
      amount: session.amount,
      currency_code: session.currency_code,
      data: { ...session.data, funding_source: fundingSource },
    });
  } catch (error) {
    deps.logger.warn(
      `[paypal] could not record funding source "${fundingSource}" of payment session ${session.id}: ${errorMessageOf(error)}`,
    );
  }
}

// The caller holds the completion lock, so no authorization of the session runs at the same time
export async function recordPayPalFundingSource(
  deps: Deps,
  sessions: (Session | null)[] | null | undefined,
  body: unknown,
): Promise<void> {
  const fundingSource = fundingSourceOf(body);
  if (fundingSource) {
    await record(deps, sessions, fundingSource);
  }
}

export async function recordCartFundingSource(
  deps: Deps & {
    query: Pick<RemoteQueryFunction, 'graph'>;
    locking: Pick<ILockingModule, 'acquire' | 'release'>;
  },
  cartId: string,
  body: unknown,
): Promise<void> {
  const fundingSource = fundingSourceOf(body);
  if (!fundingSource) {
    return;
  }
  try {
    // completeCartWorkflow and processPaymentWorkflow lock the cart id while they authorize
    await executeLocked(
      deps.locking,
      cartId,
      async () => {
        const { data } = await deps.query.graph({
          entity: 'cart',
          fields: [
            'payment_collection.payment_sessions.id',
            'payment_collection.payment_sessions.provider_id',
            'payment_collection.payment_sessions.status',
            'payment_collection.payment_sessions.amount',
            'payment_collection.payment_sessions.currency_code',
            'payment_collection.payment_sessions.data',
          ],
          filters: { id: cartId },
        });
        await record(deps, CartSessionsToUpdate.parse(data[0])?.payment_collection?.payment_sessions, fundingSource);
      },
      { timeout: LOCK_TIMEOUT_SECONDS },
    );
  } catch (error) {
    deps.logger.warn(
      `[paypal] could not record funding source "${fundingSource}" of cart ${cartId}: ${errorMessageOf(error)}`,
    );
  }
}
