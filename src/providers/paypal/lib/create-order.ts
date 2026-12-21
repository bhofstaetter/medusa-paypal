import type { InitiatePaymentInput, InitiatePaymentOutput } from '@medusajs/framework/types';
import type { z } from '@medusajs/framework/zod';

import { formatAmount } from './amount';
import { present } from './answer';
import { checkoutDetailsOf, orderLinesOf, shippingOf } from './checkout-details';
import type { PayPalClient } from './paypal-client';
import { CreatedOrder } from './response-schemas';
import { requireString } from './session-data';
import type { Intent, PayPalOptions } from './types';

export async function createOrder(
  client: PayPalClient,
  settings: PayPalOptions & Required<Pick<PayPalOptions, 'auto_capture'>>,
  input: InitiatePaymentInput,
): Promise<InitiatePaymentOutput> {
  const sessionId = requireString(input.data, 'session_id');
  const currencyCode = input.currency_code.toUpperCase();
  const amount = formatAmount(input.amount, currencyCode);
  const intent: Intent = settings.auto_capture ? 'CAPTURE' : 'AUTHORIZE';
  const details = checkoutDetailsOf(input.data);
  const shipping = details && shippingOf(details);
  const lines = details && orderLinesOf(details, currencyCode, amount);
  const { disable_funding, return_url } = settings;
  const order = await client.request('create order', 'POST', '/v2/checkout/orders', {
    schema: CreatedOrder,
    body: {
      intent,
      payment_source: { paypal: { experience_context: experienceContextOf(settings, shipping) } },
      purchase_units: [purchaseUnitOf({ sessionId, currencyCode, amount, lines, shipping }, settings)],
    },
    requestId: `${sessionId}-create`,
    representation: true,
  });
  const secureApproveUrl = secureApproveUrlOf(order);
  return {
    id: String(order.id),
    data: {
      session_id: sessionId,
      paypal_order_id: order.id,
      intent,
      currency_code: currencyCode,
      amount,
      status: order.status,
      authorization_id: null,
      capture_id: null,
      ...(disable_funding && { disable_funding }),
      ...(return_url && Boolean(secureApproveUrl) && { approve_url: secureApproveUrl }),
    },
  };
}

type Shipping = ReturnType<typeof shippingOf>;

function experienceContextOf(settings: PayPalOptions, shipping: Shipping) {
  const { brand_name, return_url, cancel_url } = settings;
  return {
    shipping_preference: shipping ? 'SET_PROVIDED_ADDRESS' : 'NO_SHIPPING',
    ...(brand_name && { brand_name }),
    ...(return_url && { return_url, cancel_url, user_action: 'PAY_NOW' }),
  };
}

function purchaseUnitOf(
  unit: {
    sessionId: string;
    currencyCode: string;
    amount: string;
    lines: ReturnType<typeof orderLinesOf>;
    shipping: Shipping;
  },
  { soft_descriptor }: PayPalOptions,
) {
  const { sessionId, currencyCode, amount, lines, shipping } = unit;
  return {
    custom_id: sessionId,
    amount: { currency_code: currencyCode, value: amount, ...(lines && { breakdown: lines.breakdown }) },
    ...(lines && { items: lines.items }),
    ...(shipping && { shipping }),
    ...(soft_descriptor && { soft_descriptor }),
  };
}

function secureApproveUrlOf({ links }: z.output<typeof CreatedOrder>): unknown {
  const approveUrl = links?.find((link) => present(link).rel === 'payer-action')?.href;
  return URL.parse(String(approveUrl))?.protocol === 'https:' ? approveUrl : undefined;
}
