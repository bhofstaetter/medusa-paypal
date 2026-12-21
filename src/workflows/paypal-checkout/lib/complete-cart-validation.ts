import type { completeCartWorkflow } from '@medusajs/medusa/core-flows';

import { CartToComplete, assertPayPalSessionsMatchCart } from './payment-matches-cart';

type ValidateHookArgs = Parameters<Parameters<typeof completeCartWorkflow.hooks.validate>[0]>;

export type CompleteCartValidation = (...args: ValidateHookArgs) => unknown;

const validations: CompleteCartValidation[] = [];

// Medusa allows one handler per hook and the plugin takes completeCartWorkflow.hooks.validate; shops add theirs here
export function addCompleteCartValidation(validation: CompleteCartValidation): void {
  validations.push(validation);
}

export async function validateCartCompletion(...args: ValidateHookArgs): Promise<void> {
  assertPayPalSessionsMatchCart(CartToComplete.parse(args[0].cart));
  for (const validation of validations) {
    // oxlint-disable-next-line no-await-in-loop -- in registration order, the first refusal wins
    await validation(...args);
  }
}
