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

  it.each(['staging', '', 'Sandbox'])('refuses the environment "%s"', (environment) => {
    expect(() => PayPalProviderService.validateOptions({ ...valid, environment })).toThrow(
      expect.objectContaining({
        type: MedusaError.Types.INVALID_DATA,
        message: 'PayPal option "environment" must be sandbox or production',
      }),
    );
  });
});
