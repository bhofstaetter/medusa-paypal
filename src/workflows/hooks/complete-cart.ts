import { completeCartWorkflow } from '@medusajs/medusa/core-flows';

import { validateCartCompletion } from '../paypal-checkout';

completeCartWorkflow.hooks.validate(validateCartCompletion);
