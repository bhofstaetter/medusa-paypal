import { MedusaError } from '@medusajs/framework/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Module = typeof import('../index.js');

const cartWith = (session: { provider_id: string; currency_code: string }) => ({
  id: 'cart_1',
  total: 100,
  currency_code: 'eur',
  shipping_address: null,
  payment_collection: { payment_sessions: [{ id: 'payses_1', amount: 100, data: null, ...session }] },
});

const OTHER_CART = cartWith({ provider_id: 'pp_system_default', currency_code: 'eur' });
const MISMATCHED_PAYPAL_CART = cartWith({ provider_id: 'pp_paypal_paypal', currency_code: 'usd' });
const CONTEXT = { container: { resolve: () => undefined } };

let module: Module;

// the registered validations live for the whole process, so every test starts with a fresh module
beforeEach(async () => {
  vi.resetModules();
  module = await import('../index.js');
});

// the hook passes Medusa's full input and step context; the validations only see what the test passes
const validate = (cart: object) =>
  Reflect.apply(module.validateCartCompletion, undefined, [{ cart, input: { id: 'cart_1' } }, CONTEXT]);

describe('validateCartCompletion', () => {
  it('accepts a cart without registered validations', async () => {
    await expect(validate(OTHER_CART)).resolves.toBeUndefined();
  });

  it('runs the shop validations in order with the hook input and context after the PayPal check', async () => {
    const calls: unknown[] = [];
    module.addCompleteCartValidation((input, context) => {
      calls.push(['first', input, context]);
      return Promise.resolve();
    });
    module.addCompleteCartValidation((input) => {
      calls.push(['second', input.cart.id]);
    });

    await validate(OTHER_CART);

    expect(calls).toEqual([
      ['first', { cart: OTHER_CART, input: { id: 'cart_1' } }, CONTEXT],
      ['second', 'cart_1'],
    ]);
  });

  it('rejects with the error of a shop validation', async () => {
    module.addCompleteCartValidation(() => {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, 'shop says no');
    });

    await expect(validate(OTHER_CART)).rejects.toThrow('shop says no');
  });

  it('rejects a PayPal mismatch before any shop validation runs', async () => {
    const shopValidation = vi.fn<() => void>();
    module.addCompleteCartValidation(shopValidation);

    await expect(validate(MISMATCHED_PAYPAL_CART)).rejects.toThrow(/does not match the cart total/);
    expect(shopValidation).not.toHaveBeenCalled();
  });
});
