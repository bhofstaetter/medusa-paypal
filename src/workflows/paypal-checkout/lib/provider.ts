import type { ConfigModule, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { PayPalClient } from '../../../providers/paypal/client';

export const PAYPAL_PROVIDER_ID = 'pp_paypal_paypal';

const PROVIDER_RESOLVE = '@bhofstaetter/medusa-paypal/providers/paypal';
const PROVIDER_CONFIG_ID = 'paypal';

const PaymentModuleConfig = z.object({
  options: z.object({ providers: z.array(z.looseObject({ resolve: z.unknown(), id: z.unknown() })) }),
});
// Medusa has checked these options with validateOptions of the provider before the plugin runs
const ProviderOptions = z.object({
  client_id: z.string(),
  client_secret: z.string(),
  environment: z.enum(['sandbox', 'production']).optional(),
  webhook_id: z.string().optional(),
});

type Limits = ConstructorParameters<typeof PayPalClient>[3];

// Keyed by the loaded configuration, so the client and its OAuth token live as long as it
const clients = new WeakMap<ConfigModule, Map<Limits, PayPalClient>>();

function providerEntryOf(config: ConfigModule) {
  const payment = PaymentModuleConfig.safeParse(config.modules?.[Modules.PAYMENT]);
  const entry = payment.data?.options.providers.find(
    ({ resolve, id }) => resolve === PROVIDER_RESOLVE || id === PROVIDER_CONFIG_ID,
  );
  if (!entry) {
    return undefined;
  }
  if (entry.id !== PROVIDER_CONFIG_ID) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Register the PayPal provider with id "${PROVIDER_CONFIG_ID}" (provider ID ${PAYPAL_PROVIDER_ID}); found id "${String(entry.id)}"`,
    );
  }
  return entry;
}

export function payPalWebhookIdOf(container: Pick<MedusaContainer, 'resolve'>): string | undefined {
  const entry = providerEntryOf(container.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE));
  return entry && ProviderOptions.parse(entry['options']).webhook_id;
}

// The provider options in medusa-config.ts are the only source of the PayPal credentials, also for the plugin parts
export function payPalClientOf(container: Pick<MedusaContainer, 'resolve'>, limits?: Limits): PayPalClient | undefined {
  const config = container.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE);
  const entry = providerEntryOf(config);
  if (!entry) {
    return undefined;
  }
  const byLimits = clients.get(config) ?? new Map<Limits, PayPalClient>();
  clients.set(config, byLimits);
  const existing = byLimits.get(limits);
  if (existing) {
    return existing;
  }
  const { client_id, client_secret, environment = 'sandbox' } = ProviderOptions.parse(entry['options']);
  const client = new PayPalClient(client_id, client_secret, environment, limits);
  byLimits.set(limits, client);
  return client;
}
