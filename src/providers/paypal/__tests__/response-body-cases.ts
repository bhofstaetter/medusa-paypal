import { capturedPayments, order, sessionData } from '../_testing';
import { recordedBody } from './recorded';
import type { stubPayPal } from './transport-stub';
import { brokenAt } from './unrecordable';

export const SIGNED_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.paypal.com/cert.pem',
  'paypal-transmission-id': 'tx-1',
  'paypal-transmission-sig': 'sig',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
};

export const capturedData = sessionData({ capture_id: 'CAP1', authorization_id: 'AUTH1', status: 'COMPLETED' });

export const paths = (stub: ReturnType<typeof stubPayPal>) =>
  stub.apiRequests().map(({ method, url }) => `${method} ${new URL(url).pathname}`);

export function orderWithRefund() {
  return brokenAt(order('COMPLETED', capturedPayments), ['purchase_units', 0, 'payments'], {
    ...capturedPayments,
    refunds: [recordedBody('authorize-capture-refund', 'get refund')],
  });
}
