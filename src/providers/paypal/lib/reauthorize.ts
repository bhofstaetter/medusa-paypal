import { MedusaError } from '@medusajs/framework/utils';

import { expiredError } from './orders';
import { PayPalApiError, pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import { IdentifiedPayment } from './response-schemas';

export async function reauthorize(client: PayPalClient, sessionId: string, authorizationId: unknown): Promise<unknown> {
  try {
    const reauthorized = await client.request(
      'reauthorize',
      'POST',
      `/v2/payments/authorizations/${pathId('payment', authorizationId)}/reauthorize`,
      { schema: IdentifiedPayment, requestId: `${sessionId}-reauthorize-${String(authorizationId)}` },
    );
    if (reauthorized.status !== 'CREATED') {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `PayPal reauthorization of ${String(authorizationId)} returned status ${String(reauthorized.status)}, the payment cannot be captured`,
      );
    }
    return reauthorized.id;
  } catch (error) {
    if (!(error instanceof PayPalApiError) || error.httpStatus !== 422) {
      throw error;
    }
    if (error.hasIssue('AUTHORIZATION_EXPIRED')) {
      throw expiredError(authorizationId);
    }
    return authorizationId;
  }
}
