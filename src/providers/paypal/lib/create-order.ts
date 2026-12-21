import type { InitiatePaymentInput, InitiatePaymentOutput } from '@medusajs/framework/types';

import { formatAmount } from './amount';
import { checkoutDetailsOf, orderLinesOf, shippingOf } from './checkout-details';
import type { PayPalClient } from './paypal-client';
import { requireString } from './session-data';
import type { Intent, PayPalOptions, PayPalOrder } from './types';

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
  const { brand_name, soft_descriptor, disable_funding, return_url, cancel_url } = settings;
  const order = await client.request<PayPalOrder>('create order', 'POST', '/v2/checkout/orders', {
    body: {
      intent,
      payment_source: {
        paypal: {
          experience_context: {
            shipping_preference: shipping ? 'SET_PROVIDED_ADDRESS' : 'NO_SHIPPING',
            ...(brand_name && { brand_name }),
            // PAY_NOW: the storefront places the order on the buyer's return, with no review step in between
            ...(return_url && { return_url, cancel_url, user_action: 'PAY_NOW' }),
          },
        },
      },
      purchase_units: [
        {
          custom_id: sessionId,
          amount: { currency_code: currencyCode, value: amount, ...(lines && { breakdown: lines.breakdown }) },
          ...(lines && { items: lines.items }),
          ...(shipping && { shipping }),
          ...(soft_descriptor && { soft_descriptor }),
        },
      ],
    },
    requestId: `${sessionId}-create`,
    representation: true,
  });
  const approveUrl = order.links?.find((link) => link.rel === 'payer-action')?.href;
  // The storefront sends the browser there; PayPal's link is https (sandbox and the spec's examples)
  const secureApproveUrl = approveUrl && URL.parse(approveUrl)?.protocol === 'https:' ? approveUrl : undefined;
  return {
    id: order.id,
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
      // Only with a return URL: without one PayPal's page leaves the buyer no way back to the shop
      ...(return_url && secureApproveUrl && { approve_url: secureApproveUrl }),
    },
  };
}
