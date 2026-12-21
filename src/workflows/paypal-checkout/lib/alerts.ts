import type { IEventBusModuleService, Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';

import { PAYPAL_ALERT_EVENT, errorMessageOf } from '../../../providers/paypal/client';
import type { PayPalAlert, RawAlert } from '../../../providers/paypal/client';

export async function emitRawAlert(container: MedusaContainer, alert: RawAlert) {
  try {
    await container.resolve<IEventBusModuleService>(Modules.EVENT_BUS).emit({ name: PAYPAL_ALERT_EVENT, data: alert });
  } catch (error) {
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .error(`[paypal] could not emit alert ${alert.kind} ${String(alert.reference)}: ${errorMessageOf(error)}`);
  }
}

export function emitPayPalAlert(container: MedusaContainer, alert: PayPalAlert) {
  return emitRawAlert(container, alert);
}
