import { flagOf } from '@bhofstaetter/medusa-paypal/env-flag';
import { defineConfig, loadEnv } from '@medusajs/framework/utils';

loadEnv(process.env.NODE_ENV || 'development', process.cwd());

// Several backend processes share locks, events and workflows only through Redis: docs/setup.md#redis
const redisUrl = process.env.REDIS_URL;

// The integration tests run the locking of the plugin against Medusa's Postgres locking provider with LOCKING_POSTGRES=true
// (also instead of the Redis one); it differs from the others: its acquire rows never expire for another owner
const lockingPostgres = process.env.LOCKING_POSTGRES === 'true';

module.exports = defineConfig({
  // A server without a built admin (medusa build) starts only with DISABLE_MEDUSA_ADMIN=true
  admin: { disable: process.env.DISABLE_MEDUSA_ADMIN === 'true' },
  plugins: [{ resolve: '@bhofstaetter/medusa-paypal', options: {} }],
  modules: [
    ...(lockingPostgres
      ? [
          {
            resolve: '@medusajs/medusa/locking',
            options: {
              providers: [{ resolve: '@medusajs/medusa/locking-postgres', id: 'locking-postgres', is_default: true }],
            },
          },
        ]
      : []),
    ...(redisUrl
      ? [
          {
            resolve: '@medusajs/medusa/event-bus-redis',
            options: { redisUrl, jobOptions: { backoff: { type: 'fixed', delay: 60_000 } } },
          },
          { resolve: '@medusajs/medusa/workflow-engine-redis', options: { redis: { redisUrl } } },
          {
            resolve: '@medusajs/medusa/caching',
            options: {
              providers: [
                {
                  resolve: '@medusajs/medusa/caching-redis',
                  id: 'caching-redis',
                  is_default: true,
                  options: { redisUrl },
                },
              ],
            },
          },
        ]
      : []),
    ...(redisUrl && !lockingPostgres
      ? [
          {
            resolve: '@medusajs/medusa/locking',
            options: {
              providers: [
                {
                  resolve: '@medusajs/medusa/locking-redis',
                  id: 'locking-redis',
                  is_default: true,
                  options: { redisUrl },
                },
              ],
            },
          },
        ]
      : []),
    ...(process.env.PAYPAL_CLIENT_ID
      ? [
          {
            resolve: '@medusajs/medusa/payment',
            options: {
              providers: [
                {
                  resolve: '@bhofstaetter/medusa-paypal/providers/paypal',
                  id: 'paypal',
                  options: {
                    client_id: process.env.PAYPAL_CLIENT_ID,
                    client_secret: process.env.PAYPAL_CLIENT_SECRET,
                    webhook_id: process.env.PAYPAL_WEBHOOK_ID,
                    environment: process.env.PAYPAL_ENVIRONMENT,
                    auto_capture: flagOf('PAYPAL_AUTO_CAPTURE', process.env.PAYPAL_AUTO_CAPTURE) ?? true,
                    disable_funding: process.env.PAYPAL_DISABLE_FUNDING
                      ? process.env.PAYPAL_DISABLE_FUNDING.split(',')
                      : undefined,
                    // brand_name: 'Muster Shop',
                    // soft_descriptor: 'MUSTER SHOP',
                    // return_url: 'https://shop.example/paypal/return',
                    // cancel_url: 'https://shop.example/checkout',
                  },
                },
              ],
            },
          },
        ]
      : []),
    {
      resolve: '@medusajs/medusa/notification',
      options: {
        providers: [
          {
            // In production the channel email needs a real provider: docs/setup.md#email
            resolve: '@medusajs/medusa/notification-local',
            id: 'local',
            options: {
              channels: process.env.NODE_ENV === 'production' ? ['feed'] : ['feed', 'email'],
            },
          },
        ],
      },
    },
  ],
});
