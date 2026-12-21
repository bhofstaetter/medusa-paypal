import type { ILockingModule } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

const PAYPAL_PROVIDER_RESOLVE = '@bhofstaetter/medusa-paypal/providers/paypal';

export const providerEntryOf = (options: Record<string, unknown> = {}, entry: Record<string, unknown> = {}) => ({
  resolve: PAYPAL_PROVIDER_RESOLVE,
  id: 'paypal',
  options: { client_id: 'id', client_secret: 'secret', webhook_id: 'wh', ...options },
  ...entry,
});

// Shape of medusa-config.ts after defineConfig: modules keyed by name, the payment module with its providers
export const configModuleOf = (...providers: unknown[]) => ({ modules: { payment: { options: { providers } } } });

export const configRegistrationOf = (...providers: unknown[]) => ({
  [ContainerRegistrationKeys.CONFIG_MODULE]: configModuleOf(...providers),
});

export function countingLocking(locking: Pick<ILockingModule, 'execute'>) {
  const count = { running: 0, most: 0 };
  const uncounted = locking.execute.bind(locking);
  const execute: ILockingModule['execute'] = async (keys, job, args) => {
    count.running++;
    count.most = Math.max(count.most, count.running);
    try {
      return await uncounted(keys, job, args);
    } finally {
      count.running--;
    }
  };
  return { count, execute };
}
