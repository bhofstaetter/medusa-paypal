import type { ProviderLoaderOptions } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { isRecord } from '../../../shared/record';

const PROVIDER_RESOLVE = '@bhofstaetter/medusa-paypal/providers/paypal';
const PROVIDER_CONFIG_ID = 'paypal';

const PaymentModuleOptions = z.object({
  providers: z.array(
    z.looseObject({ resolve: z.unknown().optional(), id: z.unknown().optional(), options: z.unknown().optional() }),
  ),
});

// Medusa hands validateOptions the very object of the entry in medusa-config.ts, however the entry names the provider
const startedOptions = new WeakSet<object>();

export function rememberStartedOptions(options: object): void {
  startedOptions.add(options);
}

function assertPayPalId(id: unknown): void {
  if (id !== PROVIDER_CONFIG_ID) {
    const found = id === undefined ? 'no id' : `id ${JSON.stringify(id)}`;
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Register the PayPal provider with id "${PROVIDER_CONFIG_ID}" (provider ID pp_paypal_${PROVIDER_CONFIG_ID}); found ${found}`,
    );
  }
}

export function payPalEntryOf(paymentModuleOptions: unknown) {
  const entry = PaymentModuleOptions.safeParse(paymentModuleOptions).data?.providers.find(
    ({ resolve, options }) => resolve === PROVIDER_RESOLVE || (isRecord(options) && startedOptions.has(options)),
  );
  if (entry) {
    assertPayPalId(entry.id);
  }
  return entry;
}

type StartOptions = Pick<ProviderLoaderOptions, 'options'> & Partial<Pick<ProviderLoaderOptions, 'moduleOptions'>>;

export function assertStartedWithPayPalId({ options, moduleOptions = options }: StartOptions): Promise<void> {
  // Medusa names no id here: it passes the options of the first entry with the id of this one, or else the module's
  const ids = PaymentModuleOptions.parse(moduleOptions)
    .providers.filter((entry) => (entry.options ?? moduleOptions) === options)
    .map(({ id }) => id);
  if (ids.length > 0 && !ids.includes(PROVIDER_CONFIG_ID)) {
    assertPayPalId(ids[0]);
  }
  return Promise.resolve();
}
