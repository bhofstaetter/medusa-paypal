import { existsSync, readFileSync, statSync } from 'node:fs';

import type { ILockingModule, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { StepResponse, WorkflowResponse, createStep, createWorkflow } from '@medusajs/framework/workflows-sdk';
import { z } from '@medusajs/framework/zod';
import {
  createApiKeysWorkflow,
  createProductsWorkflow,
  createRegionsWorkflow,
  createSalesChannelsWorkflow,
  createShippingOptionsWorkflow,
  createStockLocationsWorkflow,
  createTaxRegionsWorkflow,
  linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
} from '@medusajs/medusa/core-flows';

import {
  acquirePaymentLinkLockStep,
  releasePaymentLinkLockStep,
} from '../.medusa/server/src/workflows/payment-links/steps/acquire-lock';
import {
  recordedBody,
  recordedEvent,
  recordedReply,
  VERIFIED,
  captureOf,
  orderOf,
  authorizationAged,
  mockPayPal,
  payPalTime,
} from '../src/providers/paypal/_testing';
import type { Call } from '../src/providers/paypal/_testing';
import { cartBody, idOnly, paymentCollectionBody, tokenBody } from './http';
import type { Api } from './http';

export const PAYPAL_PROVIDER_ID = 'pp_paypal_paypal';
export const PAYPAL_ORDER_ID = 'ORDER1';
const COUNTRY = 'de';

export type Store = {
  headers: { 'x-publishable-api-key': string };
  regionId: string;
  variantId: string;
  shippingOptionId: string;
};

export function first<T>(items: T[]): T {
  const [item] = items;
  if (item === undefined) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, 'Expected at least one item');
  }
  return item;
}

async function seedSalesChannel(container: MedusaContainer) {
  const salesChannel = first(
    (await createSalesChannelsWorkflow(container).run({ input: { salesChannelsData: [{ name: 'Test channel' }] } }))
      .result,
  );
  const apiKey = first(
    (
      await createApiKeysWorkflow(container).run({
        input: { api_keys: [{ title: 'Test key', type: 'publishable', created_by: '' }] },
      })
    ).result,
  );
  await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: apiKey.id, add: [salesChannel.id] } });
  return { salesChannel, apiKey };
}

async function seedRegion(container: MedusaContainer) {
  return first(
    (
      await createRegionsWorkflow(container).run({
        input: {
          regions: [
            {
              name: 'Test region',
              currency_code: 'eur',
              countries: [COUNTRY],
              payment_providers: [PAYPAL_PROVIDER_ID],
            },
          ],
        },
      })
    ).result,
  );
}

async function seedWarehouse(container: MedusaContainer, salesChannel: { id: string }) {
  const link = container.resolve(ContainerRegistrationKeys.LINK);
  const fulfillment = container.resolve(Modules.FULFILLMENT);
  const stockLocation = first(
    (
      await createStockLocationsWorkflow(container).run({
        input: { locations: [{ name: 'Warehouse', address: { city: 'Berlin', country_code: 'DE', address_1: '' } }] },
      })
    ).result,
  );
  await link.create({
    [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
    [Modules.FULFILLMENT]: { fulfillment_provider_id: 'manual_manual' },
  });
  const fulfillmentSet = await fulfillment.createFulfillmentSets({
    name: 'Delivery',
    type: 'shipping',
    service_zones: [{ name: 'Germany', geo_zones: [{ country_code: COUNTRY, type: 'country' }] }],
  });
  await link.create({
    [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
    [Modules.FULFILLMENT]: { fulfillment_set_id: fulfillmentSet.id },
  });
  await linkSalesChannelsToStockLocationWorkflow(container).run({
    input: { id: stockLocation.id, add: [salesChannel.id] },
  });
  return fulfillmentSet;
}

async function seedShippingOption(container: MedusaContainer, fulfillmentSet: { service_zones: { id: string }[] }) {
  const fulfillment = container.resolve(Modules.FULFILLMENT);
  const shippingProfile = await fulfillment.createShippingProfiles({ name: 'Default', type: 'default' });
  const shippingOption = first(
    (
      await createShippingOptionsWorkflow(container).run({
        input: [
          {
            name: 'Standard',
            price_type: 'flat',
            provider_id: 'manual_manual',
            service_zone_id: first(fulfillmentSet.service_zones).id,
            shipping_profile_id: shippingProfile.id,
            type: { label: 'Standard', description: 'Standard', code: 'standard' },
            prices: [{ currency_code: 'eur', amount: 10 }],
            rules: [
              { attribute: 'enabled_in_store', value: 'true', operator: 'eq' },
              { attribute: 'is_return', value: 'false', operator: 'eq' },
            ],
          },
        ],
      })
    ).result,
  );
  return { shippingProfile, shippingOption };
}

async function seedProduct(container: MedusaContainer, shippingProfile: { id: string }, salesChannel: { id: string }) {
  return first(
    (
      await createProductsWorkflow(container).run({
        input: {
          products: [
            {
              title: 'Shirt',
              status: 'published',
              shipping_profile_id: shippingProfile.id,
              options: [{ title: 'Size', values: ['M'] }],
              variants: [
                {
                  title: 'M',
                  manage_inventory: false,
                  options: { Size: 'M' },
                  prices: [{ currency_code: 'eur', amount: 100 }],
                },
              ],
              sales_channels: [{ id: salesChannel.id }],
            },
          ],
        },
      })
    ).result,
  );
}

// One product at 100 EUR, flat shipping 10 EUR, no tax: every PayPal cart is worth 110.00 EUR
export async function seedStore(container: MedusaContainer): Promise<Store> {
  const { salesChannel, apiKey } = await seedSalesChannel(container);
  const region = await seedRegion(container);
  await createTaxRegionsWorkflow(container).run({ input: [{ country_code: COUNTRY, provider_id: 'tp_system' }] });
  const fulfillmentSet = await seedWarehouse(container, salesChannel);
  const { shippingProfile, shippingOption } = await seedShippingOption(container, fulfillmentSet);
  const product = await seedProduct(container, shippingProfile, salesChannel);
  return {
    headers: { 'x-publishable-api-key': apiKey.token },
    regionId: region.id,
    variantId: first(product.variants).id,
    shippingOptionId: shippingOption.id,
  };
}

const ADDRESS = {
  first_name: 'Erika',
  last_name: 'Muster',
  address_1: 'Musterstrasse 1',
  city: 'Berlin',
  postal_code: '10115',
  country_code: COUNTRY,
};

export async function createCart(api: Api, store: Store, headers: Record<string, string> = {}): Promise<string> {
  const { data: created } = await api.post(
    '/store/carts',
    {
      region_id: store.regionId,
      email: 'erika@example.com',
      shipping_address: ADDRESS,
      billing_address: ADDRESS,
      items: [{ variant_id: store.variantId, quantity: 1 }],
    },
    { headers: { ...store.headers, ...headers } },
  );
  const { cart } = cartBody.parse(created);
  await api.post(
    `/store/carts/${cart.id}/shipping-methods`,
    { option_id: store.shippingOptionId },
    { headers: store.headers },
  );
  return cart.id;
}

export async function startPayPalSession(api: Api, store: Store, cartId: string) {
  const { data: created } = await api.post(
    '/store/payment-collections',
    { cart_id: cartId },
    { headers: store.headers },
  );
  const { data } = await api.post(
    `/store/payment-collections/${paymentCollectionBody.parse(created).payment_collection.id}/payment-sessions`,
    { provider_id: PAYPAL_PROVIDER_ID },
    { headers: store.headers },
  );
  return first(paymentCollectionBody.parse(data).payment_collection.payment_sessions);
}

export function completeCart(api: Api, store: Store, cartId: string, body: object = {}) {
  return api.post(`/store/carts/${cartId}/complete`, body, { headers: store.headers, validateStatus: () => true });
}

const storedSession = z.looseObject({
  status: z.string(),
  data: z.record(z.string(), z.unknown()),
  updated_at: z.date(),
  payment: z.looseObject({ captured_at: z.date().nullable(), refunds: z.array(idOnly) }).nullish(),
});
const storedCart = z.looseObject({
  completed_at: z.date().nullable(),
  payment_collection: z.looseObject({ status: z.string(), payment_sessions: z.array(storedSession) }),
  order: idOnly.nullish(),
});

export async function sessionsOfCart(container: MedusaContainer, cartId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'cart',
    fields: [
      'completed_at',
      'payment_collection.status',
      'payment_collection.payment_sessions.status',
      'payment_collection.payment_sessions.data',
      'payment_collection.payment_sessions.updated_at',
      'payment_collection.payment_sessions.payment.captured_at',
      'payment_collection.payment_sessions.payment.refunds.id',
      'order.id',
    ],
    filters: { id: cartId },
  });
  return storedCart.parse(first(z.array(z.unknown()).parse(data)));
}

const linkLockHolders = new Map<string, { entered: () => void; gate: Promise<void> }>();
const holdUntilReleasedStep = createStep('hold-until-released', async (input: { payment_collection_id: string }) => {
  const holder = linkLockHolders.get(input.payment_collection_id);
  holder?.entered();
  await holder?.gate;
  return new StepResponse(undefined);
});
const holdPaymentLinkLockWorkflow = createWorkflow(
  'hold-payment-link-lock',
  (input: { payment_collection_id: string; timeout: number }) => {
    const lock = acquirePaymentLinkLockStep(input);
    holdUntilReleasedStep(input);
    releasePaymentLinkLockStep(lock);
    return new WorkflowResponse(input);
  },
);

function deferred() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

// A real payment link workflow step holds the lock of the collection until the returned function releases it
export async function holdPaymentLinkLock(container: MedusaContainer, paymentCollectionId: string) {
  const entered = deferred();
  const gate = deferred();
  linkLockHolders.set(paymentCollectionId, { entered: entered.resolve, gate: gate.promise });
  const run = holdPaymentLinkLockWorkflow(container).run({
    input: { payment_collection_id: paymentCollectionId, timeout: 0 },
  });
  await Promise.race([entered.promise, run]);
  return async () => {
    gate.resolve();
    await run;
  };
}

export async function holdRefundLock(container: MedusaContainer, paymentId: string) {
  const entered = deferred();
  const gate = deferred();
  const run = container
    .resolve<ILockingModule>(Modules.LOCKING)
    .execute(`payment-refund:${paymentId}`, () => (entered.resolve(), gate.promise), { timeout: 5 });
  await Promise.race([entered.promise, run]);
  return async () => {
    gate.resolve();
    await run;
  };
}

export async function eventually<T>(read: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling until Medusa's delayed event has been processed
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > until) {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'Condition not met in time');
    }
    // oxlint-disable-next-line no-await-in-loop -- see above
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

type LogLine = { level: string; message: string };

function isLogLine(entry: unknown): entry is LogLine {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'level' in entry &&
    'message' in entry &&
    typeof entry.level === 'string' &&
    typeof entry.message === 'string'
  );
}

export function loggedFromNow(): (level: string) => string[] {
  const file = process.env['LOG_FILE'] ?? '';
  const start = existsSync(file) ? statSync(file).size : 0;
  return (level) => {
    const written = existsSync(file) ? readFileSync(file).subarray(start).toString('utf8') : '';
    // The last piece is empty or a line the logger is still writing
    return written
      .split('\n')
      .slice(0, -1)
      .map((line): unknown => JSON.parse(line))
      .filter(isLogLine)
      .filter((entry) => entry.level === level)
      .map((entry) => entry.message);
  };
}

type Routes = Parameters<typeof mockPayPal>[0];
const sentUnit = z.object({
  custom_id: z.string().optional(),
  amount: z.object({ currency_code: z.string(), value: z.string() }),
});
type Unit = z.infer<typeof sentUnit>;
const sentOrder = z.object({ purchase_units: z.tuple([sentUnit], z.unknown()) });

function refundAnswer(call: Call) {
  const sent: unknown = JSON.parse(call.body ?? '{}');
  const { amount: refunded, custom_id } = z.object({ amount: z.unknown(), custom_id: z.unknown() }).parse(sent);
  return {
    ...recordedReply('authorize-capture-refund', 'refund'),
    body: { ...recordedBody<object>('authorize-capture-refund', 'refund'), amount: refunded, custom_id },
  };
}

// A recorded webhook event of this type carrying the resource as PayPal holds it for this checkout
export function webhookEvent(id: string, eventType: string, resource: object) {
  return { ...recordedEvent(eventType), id, resource };
}

type CheckoutState = { status: string; payments?: object; unit?: Unit };

function checkoutRoutes(state: CheckoutState, orderBody: () => object): Routes {
  return {
    'POST /v2/checkout/orders': (call) => {
      const sent: unknown = JSON.parse(call.body ?? '{}');
      const [unit] = sentOrder.parse(sent).purchase_units;
      state.unit = {
        custom_id: unit.custom_id,
        amount: { currency_code: unit.amount.currency_code, value: unit.amount.value },
      };
      return { status: recordedReply('order-created', 'create order').status, body: orderBody() };
    },
    [`GET /v2/checkout/orders/${PAYPAL_ORDER_ID}`]: () => ({ body: orderBody() }),
    'POST /v1/notifications/verify-webhook-signature': { body: VERIFIED },
  };
}

// The reconciliation job searches transactions in a window ending now; this checkout has none listed yet
function mockPayPalWithoutTransactions(routes: Routes) {
  const listed = { body: recordedBody('transaction-search', 'search empty') };
  return mockPayPal(
    new Proxy(routes, {
      get: (target, key): unknown =>
        typeof key === 'string' && key.startsWith('GET /v1/reporting/transactions?')
          ? listed
          : Reflect.get(target, key),
    }),
  );
}

// PayPal as seen by one checkout: recorded answers carrying the session and amount of Medusa's create request; the test
// moves the order's state. The recorded fee breakdowns stay those of the recorded 10.50 EUR payment.
export function fakePayPal() {
  const state: CheckoutState = { status: 'PAYER_ACTION_REQUIRED' };
  const orderBody = () => {
    const recorded = orderOf(state.status);
    const [unit] = recorded.purchase_units;
    return {
      ...recorded,
      id: PAYPAL_ORDER_ID,
      purchase_units: [{ ...unit, ...state.unit, payments: state.payments }],
    };
  };
  const routes = checkoutRoutes(state, orderBody);
  const calls = mockPayPalWithoutTransactions(routes);
  const amount = () => state.unit?.amount;
  // Recorded times lie in the past; PayPal stamps a capture of this checkout now
  const capture = (status = 'COMPLETED') => ({
    ...captureOf(status),
    amount: amount(),
    custom_id: state.unit?.custom_id,
    create_time: payPalTime(Date.now()),
    update_time: payPalTime(Date.now()),
  });
  const authorization = () => ({
    ...authorizationAged('AUTH1', 0),
    amount: amount(),
    custom_id: state.unit?.custom_id,
  });
  // PayPal moves the order to COMPLETED on capture, also when the capture itself stays PENDING
  const captureWith = (captureStatus: string) => () => {
    state.status = 'COMPLETED';
    state.payments = { captures: [capture(captureStatus)] };
    return { status: 201, body: orderBody() };
  };
  // The answer to capturing an authorization, as recorded, for this checkout's amount
  const captureAnswer = () => ({
    ...recordedReply('authorize-capture-refund', 'capture'),
    body: { ...recordedBody<object>('authorize-capture-refund', 'capture'), amount: amount() },
  });
  // A recorded webhook event of this type about this checkout's capture
  const captureEvent = (id: string, eventType = 'PAYMENT.CAPTURE.COMPLETED') =>
    webhookEvent(id, eventType, { ...recordedEvent(eventType).resource, ...capture(), id: 'CAP1' });
  return {
    state,
    routes,
    calls,
    orderBody,
    captureWith,
    amount,
    capture,
    authorization,
    captureAnswer,
    refundAnswer,
    captureEvent,
  };
}

export const SIGNED_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
  'paypal-transmission-id': 'transmission-1',
  'paypal-transmission-sig': 'signature',
  'paypal-transmission-time': '2026-12-17T10:00:00Z',
};

function authIdentityIdOf(token: string): string {
  const [, payload = ''] = token.split('.');
  const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return z.object({ auth_identity_id: z.string() }).parse(claims).auth_identity_id;
}

export async function loginAsAdmin(api: Api, container: MedusaContainer) {
  const credentials = { email: 'admin@example.com', password: 'admin-password' };
  const registration = await api.post('/auth/user/emailpass/register', credentials);
  const user = await container.resolve(Modules.USER).createUsers({ email: credentials.email });
  await container.resolve(Modules.AUTH).updateAuthIdentities({
    id: authIdentityIdOf(tokenBody.parse(registration.data).token),
    app_metadata: { user_id: user.id },
  });
  const login = await api.post('/auth/user/emailpass', credentials);
  return { authorization: `Bearer ${tokenBody.parse(login.data).token}` };
}

const storedPayment = z.looseObject({
  id: z.string(),
  data: z.record(z.string(), z.unknown()),
  captured_at: z.date().nullable(),
  refunds: z.array(z.looseObject({ amount: z.unknown() })),
});
const cartPayments = z.looseObject({ payment_collection: z.looseObject({ payments: z.array(storedPayment) }) });

export async function paymentOfCart(container: MedusaContainer, cartId: string) {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'cart',
    fields: [
      'payment_collection.payments.id',
      'payment_collection.payments.data',
      'payment_collection.payments.captured_at',
      'payment_collection.payments.refunds.amount',
    ],
    filters: { id: cartId },
  });
  return first(cartPayments.parse(first(z.array(z.unknown()).parse(data))).payment_collection.payments);
}

export async function loginAsCustomer(api: Api, store: Store) {
  const credentials = { email: 'erika@example.com', password: 'customer-password' };
  const registration = await api.post('/auth/customer/emailpass/register', credentials);
  await api.post(
    '/store/customers',
    { email: credentials.email },
    { headers: { ...store.headers, authorization: `Bearer ${tokenBody.parse(registration.data).token}` } },
  );
  const login = await api.post('/auth/customer/emailpass', credentials);
  return { authorization: `Bearer ${tokenBody.parse(login.data).token}` };
}
