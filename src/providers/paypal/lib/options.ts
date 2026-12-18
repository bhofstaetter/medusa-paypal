import { MedusaError } from '@medusajs/framework/utils';

export function validatePayPalOptions(options: Record<string, unknown>): void {
  for (const name of ['client_id', 'client_secret', 'webhook_id']) {
    if (typeof options[name] !== 'string' || options[name] === '') {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal option "${name}" is required`);
    }
  }
  const { environment, auto_capture, retrieve_fields, brand_name, soft_descriptor } = options;
  if (brand_name !== undefined && !(typeof brand_name === 'string' && BRAND_NAME.test(brand_name))) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "brand_name" must be 1 to 127 characters on one line',
    );
  }
  if (
    soft_descriptor !== undefined &&
    !(typeof soft_descriptor === 'string' && SOFT_DESCRIPTOR.test(soft_descriptor))
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "soft_descriptor" must be 1 to 22 characters of A-Z, a-z, 0-9, space, dash, period and asterisk',
    );
  }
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

// checkout_orders_v2.json paypal_wallet_experience_context.brand_name: minLength 1, maxLength 127, pattern ^.*$
const BRAND_NAME = /^.{1,127}$/u;
// checkout_orders_v2.json purchase_unit.soft_descriptor: PayPal cuts the request field to the 22 characters
// of its answer schema, which lists these as the supported characters
const SOFT_DESCRIPTOR = /^[A-Za-z0-9 .*-]{1,22}$/;
const PATH = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const FORBIDDEN_SEGMENTS = new Set(['constructor', 'prototype']);

function isPath(path: unknown): boolean {
  return (
    typeof path === 'string' && PATH.test(path) && path.split('.').every((segment) => !FORBIDDEN_SEGMENTS.has(segment))
  );
}
