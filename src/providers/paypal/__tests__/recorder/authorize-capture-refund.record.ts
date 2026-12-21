import { randomBytes } from 'node:crypto';

import { z } from '@medusajs/framework/zod';
import { it } from 'vitest';

import { medusaRefundCustomIdOf } from '../../lib/refunds';
import { PayPalOrder } from '../../lib/types';
import { recordEvents, recordScenario, sandboxService, settled } from './record';
import type { Scenario } from './record';

const paymentsOf = (order: PayPalOrder) => order.purchase_units?.[0]?.payments;

async function approveAndAuthorize(scenario: Scenario) {
  const { client, sessionId, step, approve } = scenario;
  const since = new Date();
  const service = sandboxService({ auto_capture: false });
  const session_id = sessionId('payses_1');
  const { id } = await step('create order', () =>
    service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
  );
  await approve(id);
  const orderPath = `/v2/checkout/orders/${id}`;
  const getOrder = () => client.request('get order', 'GET', orderPath, { schema: PayPalOrder });
  await step('get order approved', getOrder);
  const authorized = await step('authorize', () =>
    client.request('authorize order', 'POST', `${orderPath}/authorize`, {
      schema: PayPalOrder,
      requestId: `${session_id}-authorize`,
      representation: true,
    }),
  );
  const authorizationId = paymentsOf(authorized)?.authorizations?.[0]?.id ?? '';
  const authorizationPath = `/v2/payments/authorizations/${authorizationId}`;
  await step('get order authorized', getOrder);
  await step('get authorization', () =>
    client.request('get authorization', 'GET', authorizationPath, { schema: z.unknown() }),
  );
  return { since, session_id, id, getOrder, authorizationId, authorizationPath };
}

async function reauthorizeAndCapture(scenario: Scenario, run: Awaited<ReturnType<typeof approveAndAuthorize>>) {
  const { client, step } = scenario;
  const { session_id, getOrder, authorizationPath } = run;
  const reauthorize = (name: string, mock?: string) =>
    step(
      name,
      () =>
        settled(
          client.request('reauthorize', 'POST', `${authorizationPath}/reauthorize`, {
            schema: z.unknown(),
            requestId: `${session_id}-${name.replaceAll(' ', '-')}`,
          }),
        ),
      mock ? { mockResponse: { mock_application_codes: mock } } : {},
    );
  // PayPal-Mock-Response is refused (403, no body) for other reauthorize and capture issues on this account
  await reauthorize('reauthorize too soon');
  const capture = (name: string, mock?: string) =>
    step(
      name,
      () =>
        settled(
          client.request('capture', 'POST', `${authorizationPath}/capture`, {
            schema: z.looseObject({ id: z.string() }),
            body: { final_capture: true },
            requestId: `${session_id}-${name.replaceAll(' ', '-')}`,
            representation: true,
          }),
        ),
      mock ? { mockResponse: { mock_application_codes: mock } } : {},
    );
  await capture('capture expired', 'AUTHORIZATION_EXPIRED');
  const captured = await capture('capture');
  const captureId = captured instanceof Error ? '' : captured.id;
  await capture('capture again');
  await step('get order captured', getOrder);
  await step('get capture', () =>
    client.request('get capture', 'GET', `/v2/payments/captures/${captureId}`, { schema: z.unknown() }),
  );
  return captureId;
}

async function refundInParts(
  scenario: Scenario,
  run: Awaited<ReturnType<typeof approveAndAuthorize>>,
  captureId: string,
) {
  const { client, step, alias } = scenario;
  const { session_id, getOrder } = run;
  const refund = (name: string, value: string, key: string) => {
    const idempotencyKey = `ref_rec${randomBytes(6).toString('hex')}`;
    alias(idempotencyKey, key);
    const send = () =>
      client.request('refund', 'POST', `/v2/payments/captures/${captureId}/refund`, {
        schema: z.looseObject({ id: z.string() }),
        body: { amount: { value, currency_code: 'EUR' }, custom_id: medusaRefundCustomIdOf(idempotencyKey) },
        requestId: `${session_id}-refund-${idempotencyKey}`,
        representation: true,
      });
    return { first: () => step(name, () => settled(send())), replay: () => step(`${name} replayed`, send) };
  };
  const partial = refund('refund', '3.00', 'ref_1');
  const refunded = await partial.first();
  await partial.replay();
  const refundId = refunded instanceof Error ? '' : refunded.id;
  await step('get refund', () =>
    client.request('get refund', 'GET', `/v2/payments/refunds/${refundId}`, { schema: z.unknown() }),
  );
  await step('get order partially refunded', getOrder);
  await refund('refund too much', '100.00', 'ref_2').first();
  const rest = await refund('refund rest', '7.50', 'ref_3').first();
  await step('get order refunded', getOrder);
  return { refundId, restId: rest instanceof Error ? '' : rest.id };
}

// intent AUTHORIZE: approve, authorize, capture the authorization, refund it in two parts, and PayPal's refusals on the way
it('authorize-capture-refund', async () => {
  await recordScenario('authorize-capture-refund', async (scenario) => {
    const run = await approveAndAuthorize(scenario);
    const captureId = await reauthorizeAndCapture(scenario, run);
    const { refundId, restId } = await refundInParts(scenario, run, captureId);
    await recordEvents(
      scenario,
      [run.id, run.authorizationId, captureId, refundId, restId],
      [
        'CHECKOUT.ORDER.APPROVED',
        'PAYMENT.AUTHORIZATION.CREATED',
        'PAYMENT.CAPTURE.COMPLETED',
        'PAYMENT.CAPTURE.REFUNDED',
      ],
      run.since,
    );
  });
});
