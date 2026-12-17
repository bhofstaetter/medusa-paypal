import type { MedusaContainer } from '@medusajs/framework/types';

import { reconcilePayPalPayments } from '../workflows/paypal-reconciliation';

export default async function reconcilePayPalPaymentsJob(container: MedusaContainer) {
  await reconcilePayPalPayments(container, process.env);
}

export const config = { name: 'reconcile-paypal-payments', schedule: '0 * * * *' };
