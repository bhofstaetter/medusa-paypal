import { flagOf } from '@bhofstaetter/medusa-paypal/env-flag';
import { defineConfig, loadEnv } from '@medusajs/framework/utils';

loadEnv(process.env.NODE_ENV || 'development', process.cwd());

module.exports = defineConfig({
  plugins: [{ resolve: '@bhofstaetter/medusa-paypal', options: {} }],
  modules: [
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
            // In Produktion braucht Kanal email einen echten Provider: docs/setup.md#email
            resolve: '@medusajs/medusa/notification-local',
            id: 'local',
            options: {
              name: 'Local Notification Provider',
              channels: process.env.NODE_ENV === 'production' ? ['feed'] : ['feed', 'email'],
            },
          },
        ],
      },
    },
  ],
});
