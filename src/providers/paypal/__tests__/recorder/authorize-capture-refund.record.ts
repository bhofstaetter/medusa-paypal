import { randomBytes } from 'node:crypto';

import { it } from 'vitest';

import { medusaRefundCustomIdOf } from '../../lib/refunds';
import type { PayPalOrder } from '../../lib/types';
import { checkWebhookSignature } from '../../lib/webhook-signature';
import { recordEvents, recordScenario, requiredEnv, sandboxService, settled } from './record';

const FORGED_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-a5cafa77',
  'paypal-transmission-id': '00000000-0000-0000-0000-000000000000',
  'paypal-transmission-sig': 'Zm9yZ2Vk',
  'paypal-transmission-time': new Date().toISOString(),
};

const paymentsOf = (order: PayPalOrder) => order.purchase_units?.[0]?.payments;

// intent AUTHORIZE: approve, authorize, capture the authorization, refund it in two parts, and PayPal's refusals on the way
it('authorize-capture-refund', async () => {
  await recordScenario('authorize-capture-refund', async (scenario) => {
    const { client, sessionId, step, approve, alias } = scenario;
    const since = new Date();
    const service = sandboxService({ auto_capture: false });
    const session_id = sessionId('payses_1');
    const { id } = await step('create order', () =>
      service.initiatePayment({ amount: 10.5, currency_code: 'eur', data: { session_id } }),
    );
    await approve(id);
    const orderPath = `/v2/checkout/orders/${id}`;
    const getOrder = () => client.request<PayPalOrder>('get order', 'GET', orderPath);
    await step('get order approved', getOrder);
    const authorized = await step('authorize', () =>
      client.request<PayPalOrder>('authorize order', 'POST', `${orderPath}/authorize`, {
        requestId: `${session_id}-authorize`,
        representation: true,
      }),
    );
    const authorizationId = paymentsOf(authorized)?.authorizations?.[0]?.id ?? '';
    const authorizationPath = `/v2/payments/authorizations/${authorizationId}`;
    await step('get order authorized', getOrder);
    await step('get authorization', () => client.request('get authorization', 'GET', authorizationPath));
    const reauthorize = (name: string, mock?: string) =>
      step(
        name,
        () =>
          settled(
            client.request('reauthorize', 'POST', `${authorizationPath}/reauthorize`, {
              requestId: `${session_id}-${name.replaceAll(' ', '-')}`,
            }),
          ),
        mock ? { mockResponse: { mock_application_codes: mock } } : {},
      );
    await reauthorize('reauthorize too soon');
    await reauthorize('reauthorize expired', 'AUTHORIZATION_EXPIRED');
    await reauthorize('reauthorize disputed', 'TRANSACTION_DISPUTED');
    const capture = (name: string, mock?: string) =>
      step(
        name,
        () =>
          settled(
            client.request<{ id: string }>('capture', 'POST', `${authorizationPath}/capture`, {
              body: { final_capture: true },
              requestId: `${session_id}-${name.replaceAll(' ', '-')}`,
              representation: true,
            }),
          ),
        mock ? { mockResponse: { mock_application_codes: mock } } : {},
      );
    await capture('capture expired', 'AUTHORIZATION_EXPIRED');
    await capture('capture currency mismatch', 'AUTH_CURRENCY_MISMATCH');
    await capture('capture declined', 'INSTRUMENT_DECLINED');
    const captured = await capture('capture');
    const captureId = captured instanceof Error ? '' : captured.id;
    await capture('capture again');
    await step('get order captured', getOrder);
    await step('get capture', () => client.request('get capture', 'GET', `/v2/payments/captures/${captureId}`));
    const refund = (name: string, value: string, key: string) => {
      const idempotencyKey = `ref_rec${randomBytes(6).toString('hex')}`;
      alias(idempotencyKey, key);
      const send = () =>
        client.request<{ id: string }>('refund', 'POST', `/v2/payments/captures/${captureId}/refund`, {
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
    await step('get refund', () => client.request('get refund', 'GET', `/v2/payments/refunds/${refundId}`));
    await step('get order partially refunded', getOrder);
    await refund('refund too much', '100.00', 'ref_2').first();
    const rest = await refund('refund rest', '7.50', 'ref_3').first();
    await step('get order refunded', getOrder);
    const [approvedEvent] = await recordEvents(
      scenario,
      [id, authorizationId, captureId, refundId, rest instanceof Error ? '' : rest.id],
      [
        'CHECKOUT.ORDER.APPROVED',
        'PAYMENT.AUTHORIZATION.CREATED',
        'PAYMENT.CAPTURE.COMPLETED',
        'PAYMENT.CAPTURE.REFUNDED',
      ],
      since,
    );
    await step('verify forged signature', () =>
      checkWebhookSignature(client, requiredEnv('PAYPAL_WEBHOOK_ID'), JSON.stringify(approvedEvent), FORGED_HEADERS),
    );
  });
});
