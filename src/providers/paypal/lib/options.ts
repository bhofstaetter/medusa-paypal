import { MedusaError } from '@medusajs/framework/utils';

export function validatePayPalOptions(options: Record<string, unknown>): void {
  for (const name of ['client_id', 'client_secret', 'webhook_id']) {
    if (typeof options[name] !== 'string' || options[name] === '') {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `PayPal option "${name}" is required`);
    }
  }
  const { environment, auto_capture, retrieve_fields, brand_name, soft_descriptor, disable_funding } = options;
  const { return_url, cancel_url } = options;
  validateBuyerUrls(return_url, cancel_url);
  validateDisableFunding(disable_funding);
  validateBrandName(brand_name);
  validateSoftDescriptor(soft_descriptor);
  validateAutoCapture(auto_capture);
  validateEnvironment(environment);
  validateRetrieveFields(retrieve_fields);
}

function validateBuyerUrls(return_url: unknown, cancel_url: unknown): void {
  if ((return_url !== undefined || cancel_url !== undefined) && !(isBuyerUrl(return_url) && isBuyerUrl(cancel_url))) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal options "return_url" and "cancel_url" must be set together, each an absolute http or https URL written exactly as new URL(url).href writes it (lower-case scheme and host, "/" after a host without path, no default port, non-ASCII characters percent-encoded), without user info, without "#", and with only RFC 3986 characters ("%" only before two hex digits; no space, backslash, control character, | ^ [ ] { })',
    );
  }
}

function validateDisableFunding(disable_funding: unknown): void {
  if (
    disable_funding !== undefined &&
    !(
      Array.isArray(disable_funding) &&
      disable_funding.length > 0 &&
      disable_funding.every((source) => DISABLEABLE_FUNDING.includes(source))
    )
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `PayPal option "disable_funding" must be a non-empty list of PayPal JS SDK funding sources: ${DISABLEABLE_FUNDING.join(', ')}`,
    );
  }
}

function validateBrandName(brand_name: unknown): void {
  if (
    brand_name !== undefined &&
    !(typeof brand_name === 'string' && brand_name.length <= 127 && BRAND_NAME.test(brand_name))
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "brand_name" must be 1 to 127 characters on one line',
    );
  }
}

function validateSoftDescriptor(soft_descriptor: unknown): void {
  if (
    soft_descriptor !== undefined &&
    !(typeof soft_descriptor === 'string' && SOFT_DESCRIPTOR.test(soft_descriptor))
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "soft_descriptor" must be 1 to 22 characters of A-Z, a-z, 0-9, space, dash, period and asterisk',
    );
  }
}

function validateAutoCapture(auto_capture: unknown): void {
  if (auto_capture !== undefined && typeof auto_capture !== 'boolean') {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      'PayPal option "auto_capture" must be true or false; read an environment variable with flagOf',
    );
  }
}

function validateEnvironment(environment: unknown): void {
  if (environment !== undefined && environment !== 'sandbox' && environment !== 'production') {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'PayPal option "environment" must be sandbox or production');
  }
}

function validateRetrieveFields(retrieve_fields: unknown): void {
  if (retrieve_fields === undefined) {
    return;
  }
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

// The values https://developer.paypal.com/sdk/js/configuration/#disable-funding allows (read 2026-12-18)
const DISABLEABLE_FUNDING: unknown[] = [
  'card',
  'credit',
  'paylater',
  'bancontact',
  'blik',
  'eps',
  'giropay',
  'ideal',
  'mercadopago',
  'mybank',
  'p24',
  'sepa',
  'sofort',
  'venmo',
];
// checkout_orders_v2.json paypal_wallet_experience_context.brand_name: minLength 1, maxLength 127, pattern ^.*$
// Stricter than that on purpose, as a refusal by PayPal would fail every order: no control characters, and the
// length counts UTF-16 units, so an emoji counts twice
const BRAND_NAME = /^\P{Cc}+$/u;
// checkout_orders_v2.json purchase_unit.soft_descriptor: PayPal cuts the request field to the 22 characters
// of its answer schema, which lists these as the supported characters
const SOFT_DESCRIPTOR = /^[A-Za-z0-9 .*-]{1,22}$/;
// RFC 3986 characters without "#" and "[]"; PayPal refused "|", "^", "[", "{", "\\" and a "%" without two hex digits
const URI_CHARACTERS = /^(?:[\w.~!$&'()*+,;=:@/?-]|%[\dA-Fa-f]{2})*$/;
// Measured at the sandbox on 2026-12-19: PayPal accepts ftp://… as return_url (javascript: gets a 406),
// appends its token query after a fragment, and shows no way back without cancel_url. It refuses backslashes, white
// space, control characters and some other characters only when an order is created, and takes user info
// (shop.example@evil.example), so only the parser's own spelling of a URL passes: what PayPal gets is what it read
function isBuyerUrl(url: unknown): boolean {
  const parsed = typeof url === 'string' ? URL.parse(url) : null;
  return (
    parsed !== null &&
    parsed.href === url &&
    /^https?:$/.test(parsed.protocol) &&
    !parsed.username &&
    !parsed.password &&
    URI_CHARACTERS.test(url)
  );
}

const PATH = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const FORBIDDEN_SEGMENTS = new Set(['constructor', 'prototype']);

function isPath(path: unknown): boolean {
  return (
    typeof path === 'string' && PATH.test(path) && path.split('.').every((segment) => !FORBIDDEN_SEGMENTS.has(segment))
  );
}
