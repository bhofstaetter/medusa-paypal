// Replacement for the routeTree.gen.ts of the TanStack Router plugin, so tsc checks the example routes without the generator
import type { createRootRoute } from '@tanstack/react-router';

import type { Route as CheckoutRoute } from './routes/checkout';
import type { Route as PayIdRoute } from './routes/pay/$id';
import type { Route as PayPalReturnRoute } from './routes/paypal/return';

type RootRoute = ReturnType<typeof createRootRoute>;

declare module '@tanstack/react-router' {
  interface FileRoutesByPath {
    '/checkout': {
      id: '/checkout';
      path: '/checkout';
      fullPath: '/checkout';
      preLoaderRoute: typeof CheckoutRoute;
      parentRoute: RootRoute;
    };
    '/paypal/return': {
      id: '/paypal/return';
      path: '/paypal/return';
      fullPath: '/paypal/return';
      preLoaderRoute: typeof PayPalReturnRoute;
      parentRoute: RootRoute;
    };
    '/pay/$id': {
      id: '/pay/$id';
      path: '/pay/$id';
      fullPath: '/pay/$id';
      preLoaderRoute: typeof PayIdRoute;
      parentRoute: RootRoute;
    };
  }
}
