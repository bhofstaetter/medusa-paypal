import type { z } from '@medusajs/framework/zod';

import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';

export async function getOrder<S extends z.ZodType>(
  client: PayPalClient,
  orderId: string,
  schema: S,
): Promise<z.output<S>> {
  return client.request('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`, { schema: schema });
}
