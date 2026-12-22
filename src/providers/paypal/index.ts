import { ModuleProvider, Modules } from '@medusajs/framework/utils';

import { assertStartedWithPayPalId } from './lib/registration';
import { PayPalProviderService } from './lib/service';

export default ModuleProvider(Modules.PAYMENT, {
  services: [PayPalProviderService],
  loaders: [assertStartedWithPayPalId],
});
