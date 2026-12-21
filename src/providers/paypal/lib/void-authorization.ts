import { randomUUID } from 'node:crypto';

import { z } from '@medusajs/framework/zod';

import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import { PaymentStatus } from './response-schemas';

async function isVoided(client: PayPalClient, authorizationId: string): Promise<boolean> {
  try {
    const authorization = await client.request(
      'get authorization',
      'GET',
      `/v2/payments/authorizations/${pathId('payment', authorizationId)}`,
      { schema: PaymentStatus },
    );
    return authorization.status === 'VOIDED';
  } catch {
    return false;
  }
}

export async function voidAuthorization(client: PayPalClient, sessionId: string, authorizationId: string) {
  // PayPal might replay a stored error response per request id; with a new id per call a later attempt can succeed
  const requestId = `${sessionId}-void-${randomUUID()}`;
  try {
    await client.request('void', 'POST', `/v2/payments/authorizations/${pathId('payment', authorizationId)}/void`, {
      schema: z.unknown(),
      requestId,
    });
  } catch (error) {
    if (!(await isVoided(client, authorizationId))) {
      throw error;
    }
  }
}
