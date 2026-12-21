import type { IPaymentModuleService } from '@medusajs/framework/types';
import { Modules, PaymentSessionStatus } from '@medusajs/framework/utils';
import { medusaIntegrationTestRunner } from '@medusajs/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createPaymentLinkWorkflow } from '../.medusa/server/src/workflows/payment-links';
import { PAYPAL_PROVIDER_ID, fakePayPal, loginAsAdmin } from './helpers';
import { apiOf, medusaErrorBody } from './http';
import {
  orderWithOpenCollection,
  locksAndRowChangesInOrder,
  refuseSessionDeletes,
  sessionOf,
} from './payment-link-order';

const AMOUNT = 40;
const OTHER_PROVIDER_ID = 'pp_system_default';
const { CANCELED, ERROR, PENDING, REQUIRES_MORE } = PaymentSessionStatus;

medusaIntegrationTestRunner({
  testSuite: ({ api: runnerApi, getContainer }) => {
    const api = apiOf(runnerApi);
    const payment = () => getContainer().resolve<IPaymentModuleService>(Modules.PAYMENT);
    const session = (collectionId: string, status: PaymentSessionStatus, provider_id = OTHER_PROVIDER_ID) =>
      sessionOf(getContainer(), collectionId, { provider_id, status, amount: AMOUNT });
    const sessionIdsOf = async (collectionId: string) =>
      (await payment().listPaymentSessions({ payment_collection_id: collectionId })).map(({ id }) => id);
    const metadataOf = async (collectionId: string) =>
      (await payment().retrievePaymentCollection(collectionId)).metadata ?? null;

    beforeEach(() => {
      vi.stubEnv('STOREFRONT_URL', 'https://shop.example');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('deletes sessions of other providers that hold no money yet, under the completion lock, before it issues the link', async () => {
      fakePayPal();
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      const pending = await session(collectionId, PENDING);
      const requiresMore = await session(collectionId, REQUIRES_MORE);
      const paypal = await session(collectionId, PENDING, PAYPAL_PROVIDER_ID);
      const { scope, allEvents } = await locksAndRowChangesInOrder(getContainer());

      const { result } = await createPaymentLinkWorkflow(scope).run({ input: { order_id: orderId } });

      expect(result).toMatchObject({ payment_collection_id: collectionId, amount: AMOUNT, currency_code: 'eur' });
      const [lock, firstDelete, secondDelete, ...rest] = await allEvents();
      expect([lock, new Set([firstDelete, secondDelete]), ...rest]).toEqual([
        `lock paypal:payment-collection:${collectionId}`,
        new Set([`delete ${pending}`, `delete ${requiresMore}`]),
        'write token',
        `unlock paypal:payment-collection:${collectionId}`,
      ]);
      expect(await sessionIdsOf(collectionId)).toEqual([paypal]);
      expect(await metadataOf(collectionId)).toEqual({ payment_link_token: result.token });
    });

    it('issues no link when the other provider cannot delete its session', async () => {
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      const pending = await session(collectionId, PENDING);
      const { scope, allEvents } = await locksAndRowChangesInOrder(getContainer());
      await refuseSessionDeletes(getContainer());

      await expect(createPaymentLinkWorkflow(scope).run({ input: { order_id: orderId } })).rejects.toMatchObject({
        type: 'conflict',
        code: 'payment_link_conflict',
        message:
          'The open payment session of pp_system_default could not be canceled at that provider, so no payment link was created. Try again later. Nothing was changed.',
      });

      expect(await allEvents()).toEqual([
        `lock paypal:payment-collection:${collectionId}`,
        `unlock paypal:payment-collection:${collectionId}`,
      ]);
      expect(await sessionIdsOf(collectionId)).toEqual([pending]);
      expect(await metadataOf(collectionId)).toBeNull();
    });

    it.each([
      ['an errored session of another provider', ERROR, OTHER_PROVIDER_ID],
      ['a canceled session of another provider', CANCELED, OTHER_PROVIDER_ID],
      ['an open PayPal session, which the link replaces or reuses', PENDING, PAYPAL_PROVIDER_ID],
    ])('issues the link despite %s without deleting it', async (_name, status, providerId) => {
      fakePayPal();
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      const leftover = await session(collectionId, status, providerId);
      const { scope, allEvents } = await locksAndRowChangesInOrder(getContainer());

      const { result } = await createPaymentLinkWorkflow(scope).run({ input: { order_id: orderId } });

      expect(await allEvents()).toEqual([
        `lock paypal:payment-collection:${collectionId}`,
        'write token',
        `unlock paypal:payment-collection:${collectionId}`,
      ]);
      expect(await metadataOf(collectionId)).toEqual({ payment_link_token: result.token });
      expect(await sessionIdsOf(collectionId)).toEqual([leftover]);
    });

    it('answers with the link URL', async () => {
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      await payment().updatePaymentCollections(collectionId, { metadata: { payment_link_token: 'tok' } });
      const headers = await loginAsAdmin(api, getContainer());

      const { status, data } = await api.post('/admin/payment-links', { order_id: orderId }, { headers });

      expect({ status, data }).toEqual({
        status: 200,
        data: {
          payment_link: {
            payment_collection_id: collectionId,
            amount: AMOUNT,
            currency_code: 'eur',
            url: `https://shop.example/pay/${collectionId}#token=tok`,
          },
        },
      });
    });

    it('refuses an invalid STOREFRONT_URL before the workflow stores a token', async () => {
      const { orderId, collectionId } = await orderWithOpenCollection(getContainer(), AMOUNT);
      const headers = await loginAsAdmin(api, getContainer());
      vi.stubEnv('STOREFRONT_URL', 'shop.example');

      const { status, data } = await api.post(
        '/admin/payment-links',
        { order_id: orderId },
        { headers, validateStatus: () => true },
      );

      expect([status, medusaErrorBody.parse(data).message]).toEqual([
        400,
        'STOREFRONT_URL must be an absolute http(s) URL',
      ]);
      expect(await metadataOf(collectionId)).toBeNull();
    });
  },
});
