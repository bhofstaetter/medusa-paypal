import type Medusa from '@medusajs/js-sdk';
import { notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { getCookie } from '@tanstack/react-start/server';
import { z } from 'zod';

import { medusa } from './medusa';

const PAYPAL_PAYMENT_PROVIDER = 'pp_paypal_paypal';
const PAYPAL_ORDER_STATUSES_BEFORE_PAYMENT = new Set(['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED']);
// The only signal: Medusa answers 400 `not_allowed` without a code (@medusajs/inventory dist/services/inventory-module.js:86,
// same text in 2.24.1 and 2.25.0). The unit test pins this text against the installed dist.
const NOT_ENOUGH_STOCK_TEXT = 'Not enough stock available';
// Medusa's error handler passes the code of a 400 through (framework http/middlewares/error-handler.js, 2.24.1)
const PAYMENT_HELD_CODES = new Set<unknown>(['paypal_payment_held', 'payment_session_already_paid']);
const CART_CHANGED_TEXTS = ['does not match the cart total', 'the shipping address changed after PayPal approval'];

// Typed from the SDK, not from ./medusa: TanStack Start refuses the server-only module in the client build otherwise
type CompletedCart = Awaited<ReturnType<Medusa['store']['cart']['complete']>>;

const paypalSessionDataSchema = z.object({
  paypal_order_id: z.string().min(1),
  intent: z.enum(['AUTHORIZE', 'CAPTURE']),
  disable_funding: z.array(z.string()).optional(),
  // The browser follows it; PayPal's link is https
  approve_url: z.url({ protocol: /^https$/ }).optional(),
});

const statusOf = (error: unknown) => (error instanceof Error && 'status' in error ? error.status : undefined);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : '');
const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined);

async function retrieveCart() {
  const cartId = getCookie('cart_id');
  if (!cartId) return null;
  const { cart } = await medusa()
    .store.cart.retrieve(cartId)
    .catch((error: unknown) => {
      if (statusOf(error) === 404) return { cart: null };
      throw error;
    });
  return cart;
}

// Medusa's completion of an already completed cart creates nothing and returns its order
async function orderOfCompletedCart(cartId: string) {
  const completed = await medusa()
    .store.cart.complete(cartId)
    .catch((error: unknown) => {
      if (statusOf(error) === 400) return null;
      throw error;
    });
  return completed?.type === 'order' ? { orderId: completed.order.id } : 'cartExpired';
}

function assertFound(condition: unknown): asserts condition {
  if (!condition) notFound({ throw: true });
}

export const getPayPalCheckout = createServerFn({ method: 'GET' }).handler(async () => {
  const cart = await retrieveCart();
  assertFound(cart);
  const placed = cart.completed_at ? await orderOfCompletedCart(cart.id) : null;
  assertFound(placed !== 'cartExpired');
  return {
    currencyCode: cart.currency_code,
    paypalClientId: process.env.PAYPAL_CLIENT_ID ?? '',
    placedOrderId: placed?.orderId ?? null,
  };
});

export const startPayPalPayment = createServerFn({ method: 'POST' }).handler(async () => {
  const cart = await retrieveCart();
  if (!cart) return 'cartExpired';
  if (cart.completed_at) return orderOfCompletedCart(cart.id);
  try {
    const { payment_collection } = await medusa().store.payment.initiatePaymentSession(cart, {
      provider_id: PAYPAL_PAYMENT_PROVIDER,
    });
    const session = payment_collection.payment_sessions?.find(
      (candidate) => candidate.provider_id === PAYPAL_PAYMENT_PROVIDER,
    );
    const data = paypalSessionDataSchema.parse(session?.data);
    return {
      paypalOrderId: data.paypal_order_id,
      intent: data.intent,
      ...(data.disable_funding && { disableFunding: data.disable_funding }),
      ...(data.approve_url && { approveUrl: data.approve_url }),
    };
  } catch (error) {
    // the guard refuses before the delete; the provider refuses when a capture lands between the guard and the delete
    if (statusOf(error) === 400 && PAYMENT_HELD_CODES.has(codeOf(error))) return 'paymentHeld';
    throw error;
  }
});

async function payPalSessionOf(cartId: string) {
  const { cart } = await medusa().store.cart.retrieve(cartId, {
    fields:
      'payment_collection.payment_sessions.provider_id,payment_collection.payment_sessions.status,payment_collection.payment_sessions.data',
  });
  return cart.payment_collection?.payment_sessions?.find(
    (candidate) => candidate.provider_id === PAYPAL_PAYMENT_PROVIDER,
  );
}

// payment_requested_at: the backend asked PayPal for the money; the key counts, as in the backend (v0.3.0 set null)
function paypalHoldsMoney(session: Awaited<ReturnType<typeof payPalSessionOf>>) {
  return (
    session?.status === 'pending' &&
    (!PAYPAL_ORDER_STATUSES_BEFORE_PAYMENT.has(String(session.data['status'])) ||
      Object.hasOwn(session.data, 'payment_requested_at'))
  );
}

async function rejectionOf(cartId: string, approvedPayPalOrderId: string) {
  const session = await payPalSessionOf(cartId);
  if (session && session.data['paypal_order_id'] !== approvedPayPalOrderId) return 'sessionReplaced';
  const paidInMedusa = session?.status === 'authorized' || session?.status === 'captured';
  return paidInMedusa || paypalHoldsMoney(session) ? 'paymentPending' : 'paymentFailed';
}

async function unlessMoneyHeld<T extends string>(cartId: string, approvedPayPalOrderId: string, outcome: T) {
  const rejection = await rejectionOf(cartId, approvedPayPalOrderId);
  return rejection === 'paymentFailed' ? outcome : rejection;
}

async function rejectionOfFailedCompletion(error: unknown, cartId: string, approvedPayPalOrderId: string) {
  const status = statusOf(error);
  const message = messageOf(error);
  if (status === 400 && message.startsWith(NOT_ENOUGH_STOCK_TEXT)) {
    return unlessMoneyHeld(cartId, approvedPayPalOrderId, 'soldOut');
  }
  if (status === 400 && CART_CHANGED_TEXTS.some((text) => message.includes(text))) {
    return unlessMoneyHeld(cartId, approvedPayPalOrderId, 'cartChanged');
  }
  if (status === 400 || status === 422) return rejectionOf(cartId, approvedPayPalOrderId);
  throw error;
}

export const completePayPalCheckout = createServerFn({ method: 'POST' })
  .validator(z.object({ paypalOrderId: z.string().min(1), fundingSource: z.string().optional() }))
  .handler(async ({ data }) => {
    const cart = await retrieveCart();
    if (!cart) return 'cartExpired';
    // A return URL can carry any token: only an approval of the session's own PayPal order completes or shows the cart
    const session = await payPalSessionOf(cart.id);
    if (session?.data['paypal_order_id'] !== data.paypalOrderId) return 'sessionReplaced';
    if (cart.completed_at) return orderOfCompletedCart(cart.id);
    try {
      // Raw fetch on purpose: the body carries paypal_funding_source (the button clicked; PayPal reports no funding source),
      // and sdk.store.cart.complete sends no body
      const completed = await medusa().client.fetch<CompletedCart>(`/store/carts/${cart.id}/complete`, {
        method: 'POST',
        body: { paypal_funding_source: data.fundingSource },
      });
      return completed.type === 'order' ? { orderId: completed.order.id } : rejectionOf(cart.id, data.paypalOrderId);
    } catch (error) {
      return rejectionOfFailedCompletion(error, cart.id, data.paypalOrderId);
    }
  });
