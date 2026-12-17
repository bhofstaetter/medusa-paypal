import { MedusaError } from '@medusajs/framework/utils';

export function validatePayPalOptions(options: Record<string, unknown>): void {
  for (const name of ['client_id', 'client_secret', 'webhook_id']) {
    if (typeof options[name] !== 'string' || options[name] === '') {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal option "${name}" is required`);
    }
  }
  const { environment, auto_capture } = options;
  if (auto_capture !== undefined && typeof auto_capture !== 'boolean') {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "auto_capture" must be true or false; read an environment variable with flagOf',
    );
  }
  if (environment !== undefined && environment !== 'sandbox' && environment !== 'production') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal option "environment" must be sandbox or production');
  }
}
