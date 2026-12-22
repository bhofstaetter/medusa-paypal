/* oxlint-disable typescript/no-unsafe-type-assertion, no-underscore-dangle -- reaches the private module container of the payment module and the queue of the Redis event bus */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type {
  AdminOptions,
  IEventBusModuleService,
  ILockingProvider,
  MedusaContainer,
} from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import lockingPostgres from '@medusajs/medusa/locking-postgres';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { ANY_DATE } from './authorization-void-rows';
import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  first,
  loggedFromNow,
  runReconciliationJob,
  seedStore,
  startPayPalSession,
} from './helpers';
import { apiOf } from './http';
import { advisoryLocksOf } from './lock-holders';
import { locksAndRowChangesInOrder, orderWithOpenCollection, sessionOf } from './payment-link-order';

const backendRequire = createRequire(join(process.cwd(), 'package.json'));
const medusaRequire = createRequire(backendRequire.resolve('@medusajs/medusa/package.json'));
const bundlerRequire = createRequire(medusaRequire.resolve('@medusajs/admin-bundler/package.json'));
const dashboardRequire = createRequire(bundlerRequire.resolve('@medusajs/dashboard/package.json'));
type BuildAdmin = (
  options: Required<Pick<AdminOptions, 'path' | 'outDir' | 'backendUrl'>> & { vite: (config: object) => never },
) => Promise<void>;
type Dom = new (html: string, options: { url: string }) => { window: Window };
type Sdk = new (config: { baseUrl: string; auth: { type: string } }) => {
  client: { fetch: (path: string) => Promise<unknown> };
};
const isFunction = (value: unknown) => typeof value === 'function';
const adminBundler = z.object({ build: z.custom<BuildAdmin>(isFunction) });
const jsSdk = z.object({ default: z.custom<Sdk>(isFunction) });
const jsdom = z.object({ JSDOM: z.custom<Dom>(isFunction) });

const WRITTEN_AT = new Date('2026-01-02T03:04:05Z');
const amountOf = (value: number) => ({ amount: value, raw_amount: { value: String(value), precision: 20 } });

async function refundedPaymentOfOrder(container: MedusaContainer) {
  const payments = container.resolve(Modules.PAYMENT);
  const { orderId, collectionId } = await orderWithOpenCollection(container, 20);
  const sessionId = await sessionOf(container, collectionId, {
    provider_id: 'pp_system_default',
    status: PaymentSessionStatus.PENDING,
    amount: 20,
  });
  await payments.authorizePaymentSession(sessionId, {});
  const { id: paymentId } = first(await payments.listPayments({ payment_session_id: sessionId }));
  const { captures } = await payments.capturePayment({ payment_id: paymentId });
  await payments.refundPayment({ payment_id: paymentId, amount: 5 });
  const captureId = first(captures ?? []).id;
  await container.resolve(Modules.ORDER).addOrderTransactions({
    order_id: orderId,
    amount: 20,
    currency_code: 'eur',
    reference: 'capture',
    reference_id: captureId,
  });
  const storedPayment = async () =>
    first(await payments.listPayments({ id: paymentId }, { relations: ['captures', 'refunds'] }));
  return { payments, orderId, collectionId, sessionId, paymentId, captureId, storedPayment };
}

describe('login of the dashboard that the admin widgets share (admin/lib/request-json.ts)', () => {
  it('the admin build puts the backend URL and the auth settings of the shop into the names the plugin reads', async () => {
    vi.stubEnv('ADMIN_AUTH_TYPE', 'jwt');
    vi.stubEnv('ADMIN_JWT_TOKEN_STORAGE_KEY', 'shop_token');
    onTestFinished(() => void vi.unstubAllEnvs());
    const { build } = adminBundler.parse(medusaRequire('@medusajs/admin-bundler'));
    let viteConfig = {};
    const built = build({
      path: '/app',
      outDir: 'never-written',
      backendUrl: 'https://api.example',
      vite: (config) => {
        viteConfig = config;
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'config read');
      },
    });

    await expect(built).rejects.toThrow('config read');
    expect(viteConfig).toMatchObject({
      define: {
        __BACKEND_URL__: '"https://api.example"',
        __AUTH_TYPE__: '"jwt"',
        __JWT_TOKEN_STORAGE_KEY__: '"shop_token"',
      },
    });
  });

  it('the dashboard logs in with the same names and defaults', () => {
    const client = readFileSync(dashboardRequire.resolve('./src/lib/client/client.ts'), 'utf8');
    expect(client).toContain('const backendUrl = __BACKEND_URL__ ?? "/"');
    expect(client).toContain('const authType = __AUTH_TYPE__ ?? "session"');
    expect(client).toContain('const jwtTokenStorageKey = __JWT_TOKEN_STORAGE_KEY__ || undefined');
  });

  it.each([
    { type: 'session', sent: { credentials: 'include', authorization: null } },
    { type: 'jwt', sent: { credentials: 'omit', authorization: 'Bearer stored-token' } },
  ])('the SDK of the dashboard sends its $type login like the plugin', async ({ type, sent }) => {
    const { default: Medusa } = jsSdk.parse(dashboardRequire('@medusajs/js-sdk'));
    const requests: object[] = [];
    const { JSDOM } = jsdom.parse(createRequire(__filename)('jsdom'));
    const { window } = new JSDOM('', { url: 'https://example.com' });
    window.localStorage.setItem('medusa_auth_token', 'stored-token');
    vi.stubGlobal('window', window);
    vi.stubGlobal('fetch', (url: URL, { credentials, headers }: RequestInit) => {
      requests.push({ url: url.href, credentials, authorization: new Headers(headers).get('authorization') });
      return Promise.resolve(Response.json({}));
    });
    onTestFinished(() => void vi.unstubAllGlobals());

    await new Medusa({ baseUrl: 'https://example.com/medusa/', auth: { type } }).client.fetch('/admin/paypal/status');

    expect(requests).toStrictEqual([{ url: 'https://example.com/medusa/admin/paypal/status', ...sent }]);
  });
});

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    it('registers every container key the plugin resolves and lists the provider id it assumes', async () => {
      const container = getContainer();
      const keys = [
        Modules.LOCKING,
        Modules.CACHING,
        Modules.EVENT_BUS,
        Modules.NOTIFICATION,
        Modules.PAYMENT,
        ContainerRegistrationKeys.QUERY,
        ContainerRegistrationKeys.LOGGER,
        ContainerRegistrationKeys.CONFIG_MODULE,
      ];

      expect(keys.filter((key) => !container.hasRegistration(key))).toStrictEqual([]);
      const providers = await container
        .resolve<{ listPaymentProviders: () => Promise<{ id: string }[]> }>(Modules.PAYMENT)
        .listPaymentProviders();
      expect(providers.map(({ id }) => id)).toContain('pp_paypal_paypal');
    });

    it('hands the providers a module container with the session service, which lists and updates as the provider calls it', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      fakePayPal();
      const session = await startPayPalSession(api, store, await createCart(api, store));
      const providers = (
        container.resolve(Modules.PAYMENT) as unknown as {
          paymentProviderService_: { __container__: Record<string, unknown> };
        }
      ).paymentProviderService_;
      const moduleContainer = providers.__container__ as {
        logger: unknown;
        event_bus: unknown;
        paymentSessionService: {
          list(filters: { id: string }, config: { select: string[] }): Promise<{ id: string }[]>;
          update(data: { id: string; data: Record<string, unknown> }): Promise<unknown>;
        };
      };
      const sessions = moduleContainer.paymentSessionService;

      await sessions.update({ id: session.id, data: { ...session.data, w4_marker: 'set' } });
      const { data } = await container
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: 'payment_session', fields: ['data'], filters: { id: session.id } });

      expect({
        keys: [moduleContainer.logger, moduleContainer.event_bus].map((value) => typeof value),
        found: (await sessions.list({ id: session.id }, { select: ['id'] })).map(({ id }) => id),
        missing: await sessions.list({ id: 'payses_missing' }, { select: ['id'] }),
        stored: z.array(z.object({ data: z.record(z.string(), z.unknown()) })).parse(data)[0]?.data['w4_marker'],
      }).toStrictEqual({ keys: ['object', 'object'], found: [session.id], missing: [], stored: 'set' });
    });

    it("Medusa's Postgres locking provider holds an advisory lock while it executes a job (lock-holders.ts)", async () => {
      const container = getContainer();
      const { baseRepository_ } = container.resolve(Modules.PAYMENT) as unknown as {
        baseRepository_: { getFreshManager: () => unknown };
      };
      const [PostgresLocking] = lockingPostgres.services as (new (dependencies: object) => ILockingProvider)[];
      const locking = PostgresLocking && new PostgresLocking({ manager: baseRepository_.getFreshManager() });

      const during = await locking?.execute('w4_key', () => advisoryLocksOf(container));

      expect(during).toEqual([expect.any(String)]);
      expect(await advisoryLocksOf(container)).toEqual([]);
    });

    it('starts Medusa with the function that the start command exports (medusa-process.mts)', () => {
      const start = z.object({ default: z.custom(isFunction) });
      expect(start.safeParse(backendRequire('@medusajs/medusa/commands/start')).success).toBe(true);
    });

    it.runIf(process.env['REDIS_URL'])(
      'counts the open jobs of the Redis event bus in its queue_ (processes.test.ts)',
      async () => {
        const eventBus = getContainer().resolve(Modules.EVENT_BUS);
        await eventBus.emit({ name: 'paypal.alert', data: {} }, { delay: 60_000 });

        const { queue_ } = eventBus as unknown as { queue_: { getJobCounts: () => Promise<Record<string, unknown>> } };
        const { active, waiting, prioritized, delayed } = await queue_.getJobCounts();
        expect({ types: [active, waiting, prioritized].map((count) => typeof count), delayed }).toStrictEqual({
          types: ['number', 'number', 'number'],
          delayed: 1,
        });
      },
    );

    it('registers a scheduled job as the workflow job-<config.name>, which the workflow engine runs (helpers.ts runReconciliationJob)', async () => {
      fakePayPal();

      await expect(runReconciliationJob(getContainer())).resolves.toBeUndefined();
    });

    it('appends each logger line as JSON with level and message to the LOG_FILE set before the app booted (setup.ts, loggedFromNow)', async () => {
      const logged = loggedFromNow();

      getContainer().resolve(ContainerRegistrationKeys.LOGGER).warn('w4 log marker');

      expect(
        await eventually(() => Promise.resolve(logged('warn').length > 0 ? logged('warn') : undefined)),
      ).toStrictEqual(['w4 log marker']);
    });

    it.skipIf(process.env['REDIS_URL'])(
      'logs the name of an event whose subscriber throws in the local event bus (webhook-retry.test.ts)',
      async () => {
        const eventBus = getContainer().resolve<IEventBusModuleService>(Modules.EVENT_BUS);
        eventBus.subscribe('w4.failing', () => Promise.reject(new Error('w4 subscriber failed')), {
          subscriberId: 'w4-failing',
        });
        const logged = loggedFromNow();

        await eventBus.emit({ name: 'w4.failing', data: {} });

        expect(
          await eventually(() => Promise.resolve(logged('error').find((message) => message.includes('w4.failing')))),
        ).toBe('An error occurred while processing w4.failing:');
      },
    );

    it('keeps a session in the table payment_session and deletes its row for good in deletePaymentSession (deleted-session.test.ts)', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      fakePayPal();
      const session = await startPayPalSession(api, store, await createCart(api, store));
      const rows = () =>
        container
          .resolve(ContainerRegistrationKeys.PG_CONNECTION)('payment_session')
          .where({ id: session.id })
          .pluck('id');
      const before = await rows();

      await container.resolve(Modules.PAYMENT).deletePaymentSession(session.id);

      expect({ before, after: await rows() }).toStrictEqual({ before: [session.id], after: [] });
    });

    it('books the transactions of an order in the table order_transaction (checkout.refunds.test.ts refuses bookings there)', async () => {
      const container = getContainer();
      const store = await seedStore(container);
      const paypal = fakePayPal();
      const cartId = await createCart(api, store);
      await startPayPalSession(api, store, cartId);
      paypal.state.status = 'APPROVED';
      paypal.routes[`POST /v2/checkout/orders/${PAYPAL_ORDER_ID}/capture`] = paypal.captureWith('COMPLETED');
      await completeCart(api, store, cartId);

      const transactionIds = (await container.resolve(Modules.ORDER).listOrderTransactions({}, { select: ['id'] })).map(
        ({ id }) => id,
      );
      const booked = await container
        .resolve(ContainerRegistrationKeys.PG_CONNECTION)('order_transaction')
        .whereIn('id', transactionIds)
        .pluck('id');

      expect(new Set(booked)).toStrictEqual(new Set(transactionIds));
      expect(booked).not.toStrictEqual([]);
    });

    const sql = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION);

    it('reads created_at and status of a session from the table payment_session (authorization-void.test.ts, authorize.test.ts, reconciliation.test.ts, stored-sessions.ts)', async () => {
      const { payments, sessionId } = await refundedPaymentOfOrder(getContainer());

      await sql()('payment_session').where({ id: sessionId }).update({ created_at: WRITTEN_AT, status: 'error' });

      expect(await payments.retrievePaymentSession(sessionId)).toMatchObject({
        created_at: WRITTEN_AT,
        status: 'error',
      });
    });

    it('reads the status of a collection from the table payment_collection (authorize.test.ts)', async () => {
      const { payments, collectionId } = await refundedPaymentOfOrder(getContainer());

      await sql()('payment_collection').where({ id: collectionId }).update({ status: 'canceled' });

      expect(await payments.retrievePaymentCollection(collectionId)).toMatchObject({ status: 'canceled' });
    });

    it('fires a row trigger when the module updates a row of payment_collection and deletes one of payment_session (payment-link-order.ts)', async () => {
      const container = getContainer();
      const payments = container.resolve(Modules.PAYMENT);
      const { collectionId } = await orderWithOpenCollection(container, 20);
      const sessionId = await sessionOf(container, collectionId, {
        provider_id: 'pp_system_default',
        status: PaymentSessionStatus.PENDING,
        amount: 20,
      });
      const { allEvents } = await locksAndRowChangesInOrder(container);

      await payments.updatePaymentCollections(collectionId, { metadata: { w4_marker: 'set' } });
      await payments.deletePaymentSession(sessionId);

      expect(await allEvents()).toStrictEqual(['write token', `delete ${sessionId}`]);
    });

    it('reads created_at, captured_at and canceled_at of a payment from the table payment and misses a deleted row (authorization-void.canceled-order.test.ts, authorization-void.test.ts, reconciliation.test.ts, session-windows.test.ts, stored-sessions.ts)', async () => {
      const { payments, paymentId, storedPayment } = await refundedPaymentOfOrder(getContainer());
      const written = { created_at: WRITTEN_AT, captured_at: WRITTEN_AT, canceled_at: WRITTEN_AT };

      await sql()('payment').where({ id: paymentId }).update(written);

      expect(await storedPayment()).toMatchObject(written);
      await sql()('payment').where({ id: paymentId }).del();
      expect(await payments.listPayments({ id: paymentId })).toStrictEqual([]);
    });

    it('reads the captures of a payment from the table capture, whose amount is stored in amount and raw_amount (authorization-void.canceled-order.test.ts, checkout.refunds.from-paypal.test.ts, reconciliation.test.ts, stored-sessions.ts)', async () => {
      const { paymentId, captureId, storedPayment } = await refundedPaymentOfOrder(getContainer());

      await sql()('capture')
        .where({ payment_id: paymentId })
        .update({ ...amountOf(1), created_at: WRITTEN_AT });
      await sql()('capture').insert({
        id: 'capt_1',
        payment_id: paymentId,
        ...amountOf(2),
        created_at: WRITTEN_AT,
      });

      const { captures } = await storedPayment();
      expect(captures?.toSorted((a, b) => Number(a.amount) - Number(b.amount))).toMatchObject([
        { id: captureId, amount: 1, created_at: WRITTEN_AT },
        { id: 'capt_1', amount: 2, created_at: WRITTEN_AT },
      ]);
    });

    it('reads created_at of a refund from the table refund (stored-sessions.ts)', async () => {
      const { paymentId, storedPayment } = await refundedPaymentOfOrder(getContainer());

      await sql()('refund').where({ payment_id: paymentId }).update({ created_at: WRITTEN_AT });

      expect((await storedPayment()).refunds).toMatchObject([{ amount: 5, created_at: WRITTEN_AT }]);
    });

    it('lists status and updated_at of a refund', async () => {
      const { paymentId } = await refundedPaymentOfOrder(getContainer());

      const { data } = await getContainer()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({
          entity: 'payment',
          fields: ['refunds.status', 'refunds.updated_at'],
          filters: { id: paymentId },
        });

      expect(data).toMatchObject([{ refunds: [{ status: 'succeeded', updated_at: ANY_DATE }] }]);
    });

    it('reads status and canceled_at of an order from the table order (authorization-void-rows.ts, authorization-void.canceled-order.test.ts, stored-sessions.ts)', async () => {
      const { orderId } = await refundedPaymentOfOrder(getContainer());

      await sql()('order').where({ id: orderId }).update({ status: 'canceled', canceled_at: WRITTEN_AT });

      expect(await getContainer().resolve(Modules.ORDER).retrieveOrder(orderId)).toMatchObject({
        status: 'canceled',
        canceled_at: WRITTEN_AT,
      });
    });

    it('reads the reference of a transaction from the table order_transaction, where reference_id is the capture (reconciliation.test.ts)', async () => {
      const { orderId, captureId } = await refundedPaymentOfOrder(getContainer());

      await sql()('order_transaction').where({ reference_id: captureId }).update({ reference: 'refund' });

      const booked = await getContainer().resolve(Modules.ORDER).listOrderTransactions({ order_id: orderId });
      expect(booked).toMatchObject([{ reference: 'refund', reference_id: captureId }]);
    });
  },
});
