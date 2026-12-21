import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { objectContaining } from '../_testing';
import provider from '../index';
import { PayPalProviderService } from '../lib/service';

const valid = { client_id: 'id', client_secret: 'secret', webhook_id: 'WH1' };

describe('PayPal provider registration', () => {
  it('registers the service under the identifier paypal', () => {
    expect(PayPalProviderService.identifier).toBe('paypal');
    expect(provider).toMatchObject({ services: [PayPalProviderService] });
  });
});

describe('validateOptions', () => {
  it.each(['client_id', 'client_secret', 'webhook_id'])('requires %s', (name) => {
    const message = `PayPal option "${name}" is required`;

    expect(() => PayPalProviderService.validateOptions({ ...valid, [name]: undefined })).toThrow(message);
    expect(() => PayPalProviderService.validateOptions({ ...valid, [name]: '' })).toThrow(message);
    expect(() => PayPalProviderService.validateOptions({ ...valid, [name]: 5 })).toThrow(message);
  });

  it.each([undefined, 'sandbox', 'production'])('accepts the environment %s', (environment) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment })).not.toThrow();
  });

  it.each([undefined, true, false])('accepts auto_capture %s', (auto_capture) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, auto_capture })).not.toThrow();
  });

  it.each(['false', 'true', '', 0, 1, null])('refuses auto_capture %j', (auto_capture) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, auto_capture })).toThrow(
      objectContaining({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal option "auto_capture" must be true or false; read an environment variable with flagOf',
      }),
    );
  });

  it.each(['staging', '', 'Sandbox'])('refuses the environment "%s"', (environment) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment })).toThrow(
      objectContaining({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal option "environment" must be sandbox or production',
      }),
    );
  });
});

describe('validateOptions brand_name', () => {
  const message = 'PayPal option "brand_name" must be 1 to 127 characters on one line';

  it.each([undefined, 'Muster Shop GmbH', 'ä'.repeat(127), '🛒'.repeat(63)])('accepts %j', (brand_name) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, brand_name })).not.toThrow();
  });

  it.each([
    ['an empty name', ''],
    ['128 characters', 'a'.repeat(128)],
    ['64 emojis, as PayPal may count each as two characters', '🛒'.repeat(64)],
    ['the control character LF', 'Muster\nShop'],
    ['the control character CR', 'Muster\rShop'],
    ['the control character TAB', 'Muster\tShop'],
    ['the control character NUL', 'a\u0000b'],
    ['the control character NEL', 'a\u0085b'],
    ['a number', 5],
    ['null', null],
  ])('refuses %s', (_name, brand_name) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, brand_name })).toThrow(
      objectContaining({ type: MedusaError.Types.INVALID_DATA, message }),
    );
  });
});

describe('validateOptions soft_descriptor', () => {
  const message =
    'PayPal option "soft_descriptor" must be 1 to 22 characters of A-Z, a-z, 0-9, space, dash, period and asterisk';

  it.each([undefined, 'MUSTER SHOP', 'Shop-1.*', 'a'.repeat(22)])('accepts %j', (soft_descriptor) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, soft_descriptor })).not.toThrow();
  });

  it.each(['', 'a'.repeat(23), 'Café', 'Shop & Co', 'Shop_1', 'Shop\n', 5, null])('refuses %j', (soft_descriptor) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, soft_descriptor })).toThrow(
      objectContaining({ type: MedusaError.Types.INVALID_DATA, message }),
    );
  });
});

describe('validateOptions disable_funding', () => {
  const message =
    'PayPal option "disable_funding" must be a non-empty list of PayPal JS SDK funding sources: card, credit, paylater, bancontact, blik, eps, giropay, ideal, mercadopago, mybank, p24, sepa, sofort, venmo';

  it.each([
    undefined,
    ['card'],
    ['paylater', 'credit'],
    [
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
    ],
  ])('accepts %j', (disable_funding) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, disable_funding })).not.toThrow();
  });

  it.each([[[]], ['card'], ['card,credit'], [['paypal']], [['Card']], [['card', 'trustly']], [[5]], [null]])(
    'refuses %j',
    (disable_funding) => {
      expect(() => PayPalProviderService.validateOptions({ ...valid, disable_funding })).toThrow(
        objectContaining({ type: MedusaError.Types.INVALID_DATA, message }),
      );
    },
  );
});

describe('validateOptions return_url and cancel_url', () => {
  const message =
    'PayPal options "return_url" and "cancel_url" must be set together, each an absolute http or https URL written exactly as new URL(url).href writes it (lower-case scheme and host, "/" after a host without path, no default port, non-ASCII characters percent-encoded), without user info, without "#", and with only RFC 3986 characters ("%" only before two hex digits; no space, backslash, control character, | ^ [ ] { })';
  const cancel_url = 'https://shop.example/checkout';

  it.each([
    [undefined, undefined],
    ['https://shop.example/paypal/return', cancel_url],
    ['http://localhost:8000/paypal/return?shop=1', 'http://localhost:8000/checkout?canceled=1'],
    // PayPal's sandbox took these and an 8000 character URL; the spec sets no useful limit
    ['https://xn--bcher-kva.example/%C3%A4', 'https://shop.example/'],
    [`https://shop.example/${'a'.repeat(7980)}`, cancel_url],
    ["https://shop.example/a!$&()*+,;=:@~'b?a=1&b=%7C", cancel_url],
  ])('accepts %j with %j', (return_url, cancel) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, return_url, cancel_url: cancel })).not.toThrow();
  });

  // PayPal's sandbox accepted an ftp:// return_url (a javascript: one got a 406), and appends its query after a fragment
  it.each([
    ['https://shop.example/paypal/return', undefined],
    [undefined, cancel_url],
    ['https://shop.example/pay/1#token', cancel_url],
    ['https://shop.example/paypal/return', 'https://shop.example/checkout#'],
    ['javascript:alert(1)', cancel_url],
    ['https://shop.example/paypal/return', 'ftp://shop.example/checkout'],
    ['shttp://shop.example/paypal/return', cancel_url],
    ['/paypal/return', cancel_url],
    ['', cancel_url],
    [5, cancel_url],
    ['https://shop.example/paypal/return', null],
    // PayPal refuses these when the order is created (backslash, white space, control characters)
    ['https://shop.example\\paypal\\return', cancel_url],
    [' https://shop.example/paypal/return', cancel_url],
    ['https://shop.example/paypal/return ', cancel_url],
    ['https://shop.example/pay pal', cancel_url],
    ['https://shop.ex\tample/paypal/return', cancel_url],
    ['https://shop.example/paypal/return', 'https://shop.example/\ncheckout'],
    ['https://shop.example/\u0000return', cancel_url],
    ['https://shop.example/\u007freturn', cancel_url],
    ['//evil.example/paypal/return', cancel_url],
    ['https://shop.example/?q=%', cancel_url],
    ['https://shop.example/x%zz', cancel_url],
    ['https://shop.example/x%4/y', cancel_url],
    [Symbol('url'), cancel_url],
    ['https://shop.example/a|b', cancel_url],
    ['https://shop.example/?q=a^b', cancel_url],
    ['https://shop.example/a[b]', cancel_url],
    ['https://shop.example/?q={x}', cancel_url],
    ['https://shop.example/?q=a\\b', cancel_url],
    // PayPal takes these, but the URL parser would send the buyer somewhere else than the text reads
    ['https://shop.example@evil.example/', cancel_url],
    ['https://shop.example/paypal/return', 'https://user:pass@shop.example/checkout'],
    ['https://:pass@shop.example/paypal/return', cancel_url],
    ['HTTPS://shop.example/paypal/return', cancel_url],
    ['https://SHOP.example/paypal/return', cancel_url],
    ['https://bücher.example/paypal/return', cancel_url],
    ['https://shop.example/rückkehr', cancel_url],
    ['https:evil.example/paypal/return', cancel_url],
    ['https:/evil.example/paypal/return', cancel_url],
    ['https://shop.example:443/paypal/return', cancel_url],
    ['https://shop.example', cancel_url],
    ['data:text/html,hi', cancel_url],
  ])('refuses %j with %j', (return_url, cancel) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, return_url, cancel_url: cancel })).toThrow(
      objectContaining({ type: MedusaError.Types.INVALID_DATA, message }),
    );
  });
});
