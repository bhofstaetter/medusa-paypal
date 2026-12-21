import type { CaptureDTO, PaymentDTO, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { QueriedMoney } from '../../../shared/queried-money';
import type { Nullish, QueriedRow, Related } from '../../../shared/queried-money';
import { PAYPAL_PROVIDER_ID } from './provider';

const CapturedAmount = z.object({ amount: QueriedMoney }) satisfies z.ZodType<QueriedRow<Pick<CaptureDTO, 'amount'>>>;
const PaymentToCapture = z.object({
  provider_id: z.string().nullish(),
  amount: QueriedMoney,
  captures: z.array(CapturedAmount.nullable()).nullish(),
}) satisfies z.ZodType<
  Nullish<Pick<PaymentDTO, 'provider_id'>> &
    QueriedRow<Pick<PaymentDTO, 'amount'>> &
    Nullish<Related<Pick<PaymentDTO, 'captures'>, z.infer<typeof CapturedAmount> | null>>
>;

async function findPaymentToCapture(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentId: string,
): Promise<z.infer<typeof PaymentToCapture>> {
  const { data } = await query.graph({
    entity: 'payment',
    fields: ['id', 'provider_id', 'amount', 'captures.amount'],
    filters: { id: paymentId },
  });
  if (!data[0]) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Payment ${paymentId} not found`);
  }
  return PaymentToCapture.parse(data[0]);
}

export async function assertPayPalCaptureIsFull(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentId: string,
  requestedAmount: number | undefined,
): Promise<void> {
  if (requestedAmount === undefined) {
    return;
  }
  const payment = await findPaymentToCapture(query, paymentId);
  if (payment.provider_id !== PAYPAL_PROVIDER_ID) {
    return;
  }
  const captured = MathBN.sum(0, ...(payment.captures ?? []).flatMap((capture) => (capture ? [capture.amount] : [])));
  const open = MathBN.sub(payment.amount, captured);
  if (!MathBN.eq(requestedAmount, open)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `PayPal payments can only be captured in full: ${open.toString()} is open, ${requestedAmount} was requested; omit the amount or send the open amount`,
    );
  }
}
