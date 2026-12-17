import { resolve } from 'node:path';

import { MetadataStorage } from '@medusajs/framework/mikro-orm/core';
import { register } from 'ts-node';

// The example backend is the host app: its medusa-config.ts loads the built plugin from .medusa/server
process.chdir(resolve(__dirname, '../examples/backend'));
// Medusa loads medusa-config.ts and the app's src/ with native require(), like the medusa CLI it needs a TS hook
register();
MetadataStorage.clear();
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
});
