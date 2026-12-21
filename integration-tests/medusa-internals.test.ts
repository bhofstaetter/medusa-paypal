/* oxlint-disable typescript/no-unsafe-type-assertion, no-underscore-dangle -- reaches the private module container of the payment module */
import type { IEventBusModuleService } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { expect, it } from 'vitest';

import {
  PAYPAL_ORDER_ID,
  completeCart,
  createCart,
  eventually,
  fakePayPal,
  loggedFromNow,
  runReconciliationJob,
  seedStore,
  startPayPalSession,
} from './helpers';
import { apiOf } from './http';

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
  },
});
