import { MedusaError } from '@medusajs/framework/utils';

export function validatePayPalOptions(options: Record<string, unknown>): void {
  for (const name of ['client_id', 'client_secret', 'webhook_id']) {
    if (typeof options[name] !== 'string' || options[name] === '') {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal option "${name}" is required`);
    }
  }
  const { environment, auto_capture, retrieve_fields } = options;
  if (auto_capture !== undefined && typeof auto_capture !== 'boolean') {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "auto_capture" must be true or false; read an environment variable with flagOf',
    );
  }
  if (environment !== undefined && environment !== 'sandbox' && environment !== 'production') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal option "environment" must be sandbox or production');
  }
  if (retrieve_fields !== undefined) {
    const message =
      'PayPal option "retrieve_fields" must be a list of dot paths into the PayPal order, such as "payer.email_address"';
    if (!Array.isArray(retrieve_fields)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, message);
    }
    const index = retrieve_fields.findIndex((path) => !isPath(path));
    if (index !== -1) {
      const entry: unknown = retrieve_fields[index];
      const shown = typeof entry === 'string' ? JSON.stringify(entry) : typeof entry;
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `${message}; invalid entry: ${shown.length > 60 ? `${shown.slice(0, 60)}…` : shown}`,
      );
    }
  }
}

const PATH = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const FORBIDDEN_SEGMENTS = new Set(['constructor', 'prototype']);

function isPath(path: unknown): boolean {
  return (
    typeof path === 'string' && PATH.test(path) && path.split('.').every((segment) => !FORBIDDEN_SEGMENTS.has(segment))
  );
}
