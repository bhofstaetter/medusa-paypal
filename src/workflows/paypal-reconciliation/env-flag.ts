import { MedusaError } from '@medusajs/framework/utils';

// Nur leer/true/false: ein Tippfehler wie "False" darf PAYPAL_AUTO_CAPTURE nicht stillschweigend auf Sofort-Einzug lassen.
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
