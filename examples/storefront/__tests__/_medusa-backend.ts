import { beforeEach, vi } from 'vitest';

type Reply = () => Response | Promise<Response>;

export const CART = 'GET /store/carts/cart_1';
export const COMPLETE = 'POST /store/carts/cart_1/complete';
const PAYMENT_COLLECTION = 'POST /store/payment-collections';
const PAYMENT_SESSION = 'POST /store/payment-collections/paycol_1/payment-sessions';

const replies = new Map<string, Reply>();
export const sentRequests: { route: string; body: unknown }[] = [];

export const json =
  (body: unknown, status = 200): Reply =>
  () =>
    Response.json(body, { status });
export const refusal = (status: number, message: string, code?: string) => json({ message, code }, status);

export function answer(route: string, reply: Reply) {
  replies.set(route, reply);
}

export function sessionStarts(reply: Reply) {
  answer(PAYMENT_COLLECTION, json({ payment_collection: { id: 'paycol_1' } }));
  answer(PAYMENT_SESSION, reply);
}

export const startedSession = (data: unknown) =>
  json({ payment_collection: { payment_sessions: [{ provider_id: 'pp_paypal_paypal', data }] } });

function cartIsOpen() {
  answer(CART, json({ cart: { id: 'cart_1', completed_at: null } }));
}

export function cartIsPlaced(orderId: string) {
  answer(CART, json({ cart: { id: 'cart_1', completed_at: '2026-12-19T10:00:00Z' } }));
  answer(COMPLETE, json({ type: 'order', order: { id: orderId } }));
}

export function paymentStarts(data: unknown) {
  cartIsOpen();
  sessionStarts(startedSession(data));
}

export const noSessionBecause: Record<'cartExpired' | 'paymentHeld', () => void> = {
  cartExpired: () => undefined,
  paymentHeld: () => {
    cartIsOpen();
    sessionStarts(refusal(400, 'refused', 'paypal_payment_held'));
  },
};

export const cartReads = () => sentRequests.filter(({ route }) => route === CART).length;
export const completeRequests = () => sentRequests.filter(({ route }) => route === COMPLETE);

vi.stubEnv('MEDUSA_BACKEND_URL', 'http://medusa.test');
vi.stubEnv('MEDUSA_PUBLISHABLE_KEY', 'pk_test');
vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
  const route = `${init.method ?? 'GET'} ${input.pathname}`;
  const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  sentRequests.push({ route, body });
  return (replies.get(route) ?? refusal(404, 'not found'))();
});

beforeEach(() => {
  replies.clear();
  sentRequests.length = 0;
});
