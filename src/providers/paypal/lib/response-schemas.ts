import { z } from '@medusajs/framework/zod';

import { DisputableCapture, PayPalRefundDetails } from './refunds';
import { PayPalAmount, PayPalOrder, PayPalOrderPayment, PayPalUnit, orderSchemaOf } from './types';

export const SettledPayment = PayPalOrderPayment.pick({ id: true, status: true, seller_receivable_breakdown: true });
export const IdentifiedPayment = PayPalOrderPayment.pick({ id: true, status: true });
export const PaymentStatus = PayPalOrderPayment.pick({ status: true });
const Authorization = PayPalOrderPayment.omit({ seller_receivable_breakdown: true });
const { id } = PayPalOrder.shape;
const status = PayPalOrder.shape.status.optional();
const { amount, custom_id, items } = PayPalUnit;

export const CreatedOrder = PayPalOrder.pick({ id: true, status: true, links: true });
export const AuthorizableOrder = orderSchemaOf(SettledPayment, SettledPayment, { custom_id, amount }).extend({
  id,
  status,
});
export const SettledOrder = orderSchemaOf(SettledPayment, SettledPayment, {}).extend({ status });
export const RefusedOrder = orderSchemaOf(SettledPayment, SettledPayment, { amount }).extend({ status });
export const CapturableOrder = orderSchemaOf(Authorization, SettledPayment, {}).extend({ id });
export const CancelableOrder = orderSchemaOf(Authorization, IdentifiedPayment, { amount });
export const ReleasableOrder = orderSchemaOf(
  PayPalOrderPayment.pick({ id: true, status: true, create_time: true }),
  IdentifiedPayment,
  {},
);
export const StatusOrder = orderSchemaOf(Authorization.omit({ id: true }), PaymentStatus, {}).extend({ status });
export const MoneyHoldingOrder = orderSchemaOf(
  PayPalOrderPayment.pick({ status: true, create_time: true }),
  PaymentStatus,
  {},
);
export const UpdatableOrder = z.looseObject({ purchase_units: z.array(z.looseObject({ items })).optional() });
export const OrderStatus = PayPalOrder.pick({ status: true });
export const HeldPaymentOrder = orderSchemaOf(PaymentStatus, PaymentStatus, {});
export const AbandonableOrder = orderSchemaOf(
  PayPalOrderPayment.pick({ status: true, expiration_time: true }).partial({ status: true }),
  z.unknown(),
  {},
);

const ListedRefund = PayPalRefundDetails.omit({ links: true }).extend({
  id: PayPalRefundDetails.shape.id.optional(),
  amount: PayPalAmount.partial().optional(),
});
export type ListedRefund = z.output<typeof ListedRefund>;
export const OrderRefunds = z.looseObject({
  purchase_units: z
    .array(
      z.looseObject({
        payments: z
          .looseObject({ captures: z.array(DisputableCapture).optional(), refunds: z.array(ListedRefund).optional() })
          .optional(),
      }),
    )
    .optional(),
});
export const RequestedRefund = PayPalRefundDetails.pick({ id: true, status: true, seller_payable_breakdown: true });
export const FetchedRefund = PayPalRefundDetails.omit({ custom_id: true });

export const Verification = z.looseObject({ verification_status: z.unknown().optional() }).catch({});
export const Token = z.looseObject({ access_token: z.string(), expires_in: z.union([z.number(), z.string()]) });
