import { z } from '@medusajs/framework/zod';

import { listed, readable } from './answer';
import { DisputableCapture, PayPalRefundDetails } from './refunds';
import { PayPalOrder, PayPalOrderPayment, PayPalUnit, orderFieldsOf } from './types';

export const SettledPayment = readable(
  PayPalOrderPayment.pick({ id: true, status: true, seller_receivable_breakdown: true }),
);
export const IdentifiedPayment = readable(PayPalOrderPayment.pick({ id: true, status: true }));
export const PaymentStatus = readable(PayPalOrderPayment.pick({ status: true }));
const Authorization = readable(PayPalOrderPayment.omit({ seller_receivable_breakdown: true }));
const { id, status } = PayPalOrder.shape;
const { amount, custom_id, items } = PayPalUnit;

export const CreatedOrder = readable(PayPalOrder.pick({ id: true, status: true, links: true }));
export const AuthorizableOrder = readable(
  orderFieldsOf(SettledPayment, SettledPayment, { custom_id, amount }).extend({ id, status }),
);
export const SettledOrder = readable(orderFieldsOf(SettledPayment, SettledPayment, {}).extend({ status }));
export const RefusedOrder = readable(orderFieldsOf(SettledPayment, SettledPayment, { amount }).extend({ status }));
export const CapturableOrder = readable(orderFieldsOf(Authorization, SettledPayment, {}).extend({ id }));
export const CancelableOrder = readable(orderFieldsOf(Authorization, IdentifiedPayment, { amount })).nullish();
export const ReleasableOrder = readable(
  orderFieldsOf(
    readable(PayPalOrderPayment.pick({ id: true, status: true, create_time: true })),
    IdentifiedPayment,
    {},
  ),
).nullish();
export const StatusOrder = readable(
  orderFieldsOf(
    readable(PayPalOrderPayment.pick({ status: true, create_time: true, expiration_time: true })),
    PaymentStatus,
    {},
  ).extend({ status }),
);
export const MoneyHoldingOrder = readable(
  orderFieldsOf(readable(PayPalOrderPayment.pick({ status: true, create_time: true })), PaymentStatus, {}),
);
export const UpdatableOrder = readable(z.object({ purchase_units: listed(readable(z.object({ items }))) }));
export const HeldPaymentOrder = readable(orderFieldsOf(PaymentStatus, PaymentStatus, {}));
export const AbandonableOrder = readable(
  orderFieldsOf(readable(PayPalOrderPayment.pick({ status: true, expiration_time: true })), z.unknown(), {}),
).nullish();

const ListedRefund = PayPalRefundDetails.omit({ links: true });
export type ListedRefund = z.output<typeof ListedRefund>;
const RefundPayments = z.object({
  captures: listed(DisputableCapture),
  refunds: z.array(readable(ListedRefund)).nullish(),
});
export const OrderRefunds = readable(
  z.object({ purchase_units: listed(readable(z.object({ payments: readable(RefundPayments).nullish() }))) }),
);
export const RequestedRefund = readable(
  PayPalRefundDetails.pick({ id: true, status: true, seller_payable_breakdown: true }),
);
export const FetchedRefund = readable(PayPalRefundDetails.omit({ custom_id: true })).nullish();

export const Verification = readable(z.object({ verification_status: z.unknown() }));
export const Token = readable(z.object({ access_token: z.unknown(), expires_in: z.unknown() })).nullish();
