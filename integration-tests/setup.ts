import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { register } from 'ts-node';
import { beforeAll } from 'vitest';

// The example backend is the host app: its medusa-config.ts loads the built plugin from .medusa/server
process.chdir(resolve(__dirname, '../examples/backend'));
// Medusa loads medusa-config.ts and the app's src/ with native require(), like the medusa CLI it needs a TS hook
register();
// The runner's own default is the OS user
process.env['DB_USERNAME'] ??= 'postgres';
// medusa-config.ts registers the PayPal provider only with credentials; PayPal itself is stubbed via fetch
Object.assign(process.env, {
  PAYPAL_CLIENT_ID: 'test-client-id',
  PAYPAL_CLIENT_SECRET: 'test-client-secret',
  PAYPAL_WEBHOOK_ID: 'WHTEST',
  PAYPAL_ENVIRONMENT: 'sandbox',
  STOREFRONT_URL: 'http://localhost:8000',
  MEDUSA_DISABLE_TELEMETRY: 'true',
  // Medusa's logger reads LOG_FILE once when it loads and appends each line as JSON; loggedFromNow() reads it
  LOG_FILE: join(tmpdir(), `medusa-paypal-integration-${process.pid}.log`),
});

// Files share one Redis, a retry job a previous file's app left queued must not run in this file's app.
// Registered here, this hook runs before the runner's own beforeAll boots the app.
beforeAll(async () => {
  if (!process.env['REDIS_URL']) return;
  const medusa = createRequire(require.resolve('@medusajs/medusa/package.json'));
  // oxlint-disable-next-line no-unsafe-type-assertion -- ioredis is only a transitive dependency, so it has no types here
  const Redis = medusa('ioredis') as new (url: string) => {
    flushall(): Promise<unknown>;
    disconnect(): void;
  };
  const redis = new Redis(process.env['REDIS_URL']);
  await redis.flushall();
  redis.disconnect();
});
