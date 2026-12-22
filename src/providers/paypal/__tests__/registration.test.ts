import { logger as medusaLogger } from '@medusajs/framework/logger';
import { moduleLoader, registerMedusaModule } from '@medusajs/framework/modules-sdk';
import { Modules, createMedusaContainer, getModuleLoader, setModuleLoader } from '@medusajs/framework/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import payPalProvider from '../index';

const PAYPAL = './src/providers/paypal/index.ts';
const FOREIGN = '@medusajs/medusa/payment-stripe';
const optionsOf = () => ({ client_id: 'id', client_secret: 'secret', webhook_id: 'wh' });

async function loadIntoModuleWithoutDatabase(...providers: object[]): Promise<void> {
  await moduleLoader({
    container: createMedusaContainer(),
    logger: medusaLogger,
    moduleResolutions: registerMedusaModule({
      moduleKey: Modules.EVENT_BUS,
      moduleDeclaration: {
        scope: 'internal',
        resolve: '@medusajs/medusa/event-bus-local',
        options: { providers },
      },
    }),
  });
}

describe('start of the PayPal provider', () => {
  const medusasLoader = getModuleLoader();
  beforeAll(() => {
    setModuleLoader({
      canLoad: (path) => path.endsWith('/src/providers/paypal/index.ts'),
      import: () => Promise.resolve({ default: payPalProvider }),
    });
  });
  afterAll(() => {
    setModuleLoader(medusasLoader);
  });

  it.each([
    ['another id', { id: 'shop' }, 'found id "shop"'],
    ['an empty id', { id: '' }, 'found id ""'],
    ['an undefined id', { id: undefined }, 'found no id'],
    ['no id', {}, 'found no id'],
  ])('stops for a PayPal entry with %s', async (_name, id, found) => {
    await expect(loadIntoModuleWithoutDatabase({ resolve: PAYPAL, ...id, options: optionsOf() })).rejects.toThrow(
      `Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); ${found}`,
    );
  });

  it.each([
    ['with options', { options: { key: 'foreign' } }],
    ['without options', {}],
  ])('stops for a PayPal entry without id behind another provider without id %s', async (_name, foreign) => {
    await expect(
      loadIntoModuleWithoutDatabase(
        { resolve: FOREIGN, ...foreign },
        { resolve: FOREIGN, id: 'paypal', options: {} },
        { resolve: PAYPAL, options: optionsOf() },
      ),
    ).rejects.toThrow('Register the PayPal provider with id "paypal" (provider ID pp_paypal_paypal); found no id');
  });

  it.each([
    ['no other provider', []],
    ['another provider without id', [{ resolve: FOREIGN, options: { key: 'foreign' } }]],
    ['another provider without id and options', [{ resolve: FOREIGN }]],
    ['another provider with the same id and no options', [{ resolve: FOREIGN, id: 'paypal' }]],
    ['another provider with the same id', [{ resolve: FOREIGN, id: 'paypal', options: { key: 'foreign' } }]],
  ])('goes on for a PayPal entry with id paypal next to %s', async (_name, others) => {
    await expect(
      loadIntoModuleWithoutDatabase(...others, { resolve: PAYPAL, id: 'paypal', options: optionsOf() }),
    ).resolves.toBeUndefined();
  });

  it('goes on when Medusa passes a copy of the options, so that no entry can be told to be the own one', async () => {
    const providers = [{ resolve: PAYPAL, id: 'paypal', options: optionsOf() }];
    const container = createMedusaContainer();

    await expect(
      Promise.all(
        (payPalProvider.loaders ?? []).map(async (loader) =>
          loader({ container, options: optionsOf(), moduleOptions: { providers } }),
        ),
      ),
    ).resolves.toEqual([undefined]);
  });

  it('goes on without a PayPal entry', async () => {
    await expect(
      loadIntoModuleWithoutDatabase({ resolve: FOREIGN }, { resolve: FOREIGN, id: 'shop' }),
    ).resolves.toBeUndefined();
  });
});
