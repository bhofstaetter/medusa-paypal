import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import provider from '../index';
import PayPalProviderService from '../service';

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
      expect.objectContaining({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal option "auto_capture" must be true or false; read an environment variable with flagOf',
      }),
    );
  });

  it.each(['staging', '', 'Sandbox'])('refuses the environment "%s"', (environment) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment })).toThrow(
      expect.objectContaining({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal option "environment" must be sandbox or production',
      }),
    );
  });
});
