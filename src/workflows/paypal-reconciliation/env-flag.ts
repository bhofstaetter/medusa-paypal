import { MedusaError } from '@medusajs/framework/utils';

// Only empty/true/false: a typo such as "False" must not silently leave PAYPAL_AUTO_CAPTURE on immediate capture.
export function flagOf(name: string, raw: string | undefined): boolean | undefined {
  const value = raw?.trim() ?? '';
  if (value === '') {
    return undefined;
  }
  if (value !== 'true' && value !== 'false') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `${name} must be empty, "true" or "false", got "${raw}"`);
  }
  return value === 'true';
}
