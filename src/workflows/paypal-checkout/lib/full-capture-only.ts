import type { BigNumberInput, RemoteQueryFunction } from '@medusajs/framework/types';
import { MathBN, MedusaError } from '@medusajs/framework/utils';

import { PAYPAL_PROVIDER_ID } from './provider';

type PaymentToCapture = {
  provider_id: string;
  amount: BigNumberInput;
  captures?: ({ amount: BigNumberInput } | null)[] | null;
};

async function findPaymentToCapture(
  query: Pick<RemoteQueryFunction, 'graph'>,
  paymentId: string,
): Promise<PaymentToCapture> {
  const { data } = await query.graph({
    entity: 'payment',
    fields: ['id', 'provider_id', 'amount', 'captures.amount'],
    filters: { id: paymentId },
  });
  const [payment] = data;
  if (!payment) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `Payment ${paymentId} not found`);
  }
  return payment;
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
