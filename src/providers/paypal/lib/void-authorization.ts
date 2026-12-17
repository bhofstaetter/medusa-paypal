import { randomUUID } from 'node:crypto';

import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import type { PayPalOrderPayment } from './types';

async function isVoided(client: PayPalClient, authorizationId: string): Promise<boolean> {
  try {
    const authorization = await client.request<PayPalOrderPayment>(
      'get authorization',
      'GET',
      `/v2/payments/authorizations/${pathId('payment', authorizationId)}`,
    );
    return authorization.status === 'VOIDED';
  } catch {
    return false;
  }
}

export async function voidAuthorization(client: PayPalClient, sessionId: string, authorizationId: string) {
  // PayPal könnte eine gespeicherte Fehlerantwort je Request-Id wiederholen; mit neuer Id je Aufruf heilt ein späterer Versuch
  const requestId = `${sessionId}-void-${randomUUID()}`;
  try {
    await client.request('void', 'POST', `/v2/payments/authorizations/${pathId('payment', authorizationId)}/void`, {
      requestId,
    });
  } catch (error) {
    if (!(await isVoided(client, authorizationId))) {
      throw error;
    }
  }
}
