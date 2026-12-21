import { ModuleProvider, Modules } from '@medusajs/framework/utils';

import { PayPalProviderService } from './lib/service';

export default ModuleProvider(Modules.PAYMENT, { services: [PayPalProviderService] });
