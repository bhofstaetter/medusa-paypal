import type { SubscriberArgs, SubscriberConfig } from '@medusajs/framework';

import { PAYPAL_RECONCILE_EVENT } from '../providers/paypal/client';
import type { ReconcileRequest } from '../providers/paypal/client';
import { reconcilePayPalSessionsOf } from '../workflows/paypal-reconciliation';

export default async function paypalReconcileSessionSubscriber({ event, container }: SubscriberArgs<ReconcileRequest>) {
  await reconcilePayPalSessionsOf(container, event.data, process.env);
}

export const config: SubscriberConfig = { event: PAYPAL_RECONCILE_EVENT };
