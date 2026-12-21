import type { PayPalClient } from './paypal-client';
import { Verification } from './response-schemas';

const SIGNATURE_HEADERS = {
  auth_algo: 'paypal-auth-algo',
  cert_url: 'paypal-cert-url',
  transmission_id: 'paypal-transmission-id',
  transmission_sig: 'paypal-transmission-sig',
  transmission_time: 'paypal-transmission-time',
};

function headerValue(headers: Record<string, unknown>, name: string): string | undefined {
  const value = headers[name];
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first : undefined;
}

export function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export type WebhookSignatureCheck = 'authentic' | 'rejected' | 'unsigned';

export async function checkWebhookSignature(
  client: PayPalClient,
  webhookId: string,
  rawBody: string,
  headers: Record<string, unknown>,
): Promise<WebhookSignatureCheck> {
  const fields = Object.entries(SIGNATURE_HEADERS).map(([field, header]) => [field, headerValue(headers, header)]);
  if (fields.some(([, value]) => value === undefined)) {
    return 'unsigned';
  }
  const members = [...fields, ['webhook_id', webhookId]].map(
    ([field, value]) => `${JSON.stringify(field)}:${JSON.stringify(value)}`,
  );
  const body = `{${members.join(',')},"webhook_event":${rawBody}}`;
  const result = await client.request(
    'verify webhook signature',
    'POST',
    '/v1/notifications/verify-webhook-signature',
    { schema: Verification, body, retry: true },
  );
  return result.verification_status === 'SUCCESS' ? 'authentic' : 'rejected';
}
