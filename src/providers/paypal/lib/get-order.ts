import { pathId } from './paypal-client';
import type { PayPalClient } from './paypal-client';
import type { PayPalOrder } from './types';

export async function getOrder(client: PayPalClient, orderId: string): Promise<PayPalOrder> {
  return client.request<PayPalOrder>('get order', 'GET', `/v2/checkout/orders/${pathId('order', orderId)}`);
}
