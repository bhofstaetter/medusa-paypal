import type { ICachingModuleService, Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

import { CALL_LIMITS, PayPalApiError, errorMessageOf, isRetryable } from '../../../providers/paypal/client';
import type { PayPalClient } from '../../../providers/paypal/client';
import { payPalClientOf, payPalSettingsOf, payPalWebhookIdOf } from '../../paypal-checkout';
import { isSearchNotPermitted, searchPage } from './transaction-search';
import { REQUIRED_WEBHOOK_EVENTS, webhookSubscriptionOf } from './webhook-subscription';

type Check = { state: 'ok' } | { state: 'failed' | 'unknown'; reason: string };
const LastRun = z.object({ at: z.string(), succeeded: z.boolean() });
type LastRun = z.infer<typeof LastRun>;
const CachedStatus = z.looseObject({ checked_at: z.string() });

const STATUS_KEY = 'paypal:status';
// Reloading the page within this time asks PayPal nothing
const STATUS_TTL_SECONDS = 60;
const LAST_RUN_KEY = 'paypal:reconciliation:last-run';
const LAST_RUN_TTL_SECONDS = 7 * 24 * 60 * 60;
// PayPal indexes transactions hours late and refuses a start it has not indexed yet (404 INVALID_REQUEST)
const SEARCH_PROBE_MS = 24 * 60 * 60 * 1000;
const OK: Check = { state: 'ok' };
const NO_TOKEN: Check = { state: 'unknown', reason: 'no PayPal access token' };
const NO_RUN: Check = {
  state: 'unknown',
  reason:
    'no run recorded: none since the backend started, none in the last 7 days, or the job runs in another process without a shared cache',
};

// Medusa's caching module, registered by default from 2.24.1 (the old cache module no longer is). A medusa-config.ts
// without it leaves the page uncached and without the last run; resolving it may then throw
function cacheOf(container: MedusaContainer): ICachingModuleService | undefined {
  try {
    return container.resolve<ICachingModuleService | undefined>(Modules.CACHING);
  } catch {
    return undefined;
  }
}

// Written after each hourly run; the default in-memory provider keeps it per process and only until a restart
export async function recordReconciliationRun(container: MedusaContainer, at: Date, succeeded: boolean) {
  const run: LastRun = { at: at.toISOString(), succeeded };
  // The run's own error and lock release come first
  try {
    await cacheOf(container)?.set({ key: LAST_RUN_KEY, data: run, ttl: LAST_RUN_TTL_SECONDS });
  } catch (error) {
    container
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .warn(`[paypal] could not store the last reconciliation run: ${errorMessageOf(error)}`);
  }
}

// Only PayPal's error codes and debug id reach the admin; any other error text stays in the server log
function failureOf(logger: Logger, error: unknown, failed: (error: PayPalApiError) => boolean): Check {
  if (!(error instanceof PayPalApiError)) {
    logger.error(`[paypal] status check failed: ${errorMessageOf(error)}`);
    return { state: 'unknown', reason: 'unexpected error, see the server log' };
  }
  return { state: failed(error) ? 'failed' : 'unknown', reason: error.message };
}

const definite = (error: PayPalApiError) => !isRetryable(error);

async function webhookCheckOf(logger: Logger, client: PayPalClient, webhookId: string) {
  try {
    const { url, missing } = await webhookSubscriptionOf(client, webhookId);
    return {
      state: missing.length === 0 ? 'ok' : 'failed',
      url,
      subscribed: REQUIRED_WEBHOOK_EVENTS.filter((name) => !missing.includes(name)),
      missing,
    };
  } catch (error) {
    return failureOf(logger, error, definite);
  }
}

async function searchCheckOf(logger: Logger, client: PayPalClient, now: Date) {
  try {
    await searchPage(client, { start: new Date(now.getTime() - SEARCH_PROBE_MS), end: now }, 1, 1);
    return OK;
  } catch (error) {
    return failureOf(logger, error, isSearchNotPermitted);
  }
}

async function lastRunOf(
  cache: ICachingModuleService | undefined,
): Promise<Check | { state: 'ok' | 'failed'; at: string }> {
  const run = LastRun.safeParse(await cache?.get({ key: LAST_RUN_KEY }).catch(() => null));
  return run.success ? { state: run.data.succeeded ? 'ok' : 'failed', at: run.data.at } : NO_RUN;
}

// Read-only: emits no alert and changes nothing, so the page and the daily check share the checks but not the effects
export async function payPalStatusOf(container: MedusaContainer, now = new Date()) {
  const cache = cacheOf(container);
  const cached = CachedStatus.safeParse(await cache?.get({ key: STATUS_KEY }).catch(() => null));
  if (cached.success) {
    return cached.data;
  }
  const status = await checkPayPal(container, now, cache);
  await cache?.set({ key: STATUS_KEY, data: status, ttl: STATUS_TTL_SECONDS }).catch(() => undefined);
  return status;
}

async function checkPayPal(container: MedusaContainer, now: Date, cache: ICachingModuleService | undefined) {
  const client = payPalClientOf(container, CALL_LIMITS);
  if (!client) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, 'The PayPal provider is not registered');
  }
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  // One token first, which the parallel checks then share
  const credentials = await client.authenticate().then(
    () => OK,
    (error: unknown) => failureOf(logger, error, definite),
  );
  const authenticated = credentials.state === 'ok';
  const [webhook, transaction_search, last_reconciliation] = await Promise.all([
    authenticated ? webhookCheckOf(logger, client, payPalWebhookIdOf(container) ?? '') : NO_TOKEN,
    authenticated ? searchCheckOf(logger, client, now) : NO_TOKEN,
    lastRunOf(cache),
  ]);
  return {
    checked_at: now.toISOString(),
    settings: payPalSettingsOf(container),
    credentials,
    webhook,
    transaction_search,
    last_reconciliation,
  };
}
