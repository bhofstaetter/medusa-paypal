import { completeCartWorkflow } from '@medusajs/medusa/core-flows';

import { assertPayPalSessionsMatchCart } from '../paypal-checkout';

completeCartWorkflow.hooks.validate(({ cart }) => {
  assertPayPalSessionsMatchCart(cart);
});
