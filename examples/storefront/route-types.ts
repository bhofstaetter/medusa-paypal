// Replacement for the routeTree.gen.ts of the TanStack Router plugin, so tsc checks the example routes without the generator
import type { AnyContext, Register, RootRoute, Router } from '@tanstack/react-router';

import type { Route as CheckoutRoute } from './routes/checkout';
import type { Route as PayIdRoute } from './routes/pay/$id';
import type { Route as PayPalReturnRoute } from './routes/paypal/return';

interface FileRoutesById {
  __root__: RouteTreeRoot;
  '/checkout': typeof CheckoutRoute;
  '/paypal/return': typeof PayPalReturnRoute;
  '/pay/$id': typeof PayIdRoute;
}
type FileRoutesByFullPath = Omit<FileRoutesById, '__root__'>;

interface FileRouteTypes {
  fileRoutesByFullPath: FileRoutesByFullPath;
  fullPaths: keyof FileRoutesByFullPath;
  fileRoutesByTo: FileRoutesByFullPath;
  to: keyof FileRoutesByFullPath;
  id: keyof FileRoutesById;
  fileRoutesById: FileRoutesById;
}

interface RootRouteChildren {
  CheckoutRoute: typeof CheckoutRoute;
  PaypalReturnRoute: typeof PayPalReturnRoute;
  PayIdRoute: typeof PayIdRoute;
}

type RouteTreeRoot = RootRoute<
  Register,
  undefined,
  {},
  AnyContext,
  AnyContext,
  {},
  undefined,
  RootRouteChildren,
  FileRouteTypes
>;

declare module '@tanstack/react-router' {
  interface FileRoutesByPath {
    '/checkout': {
      id: '/checkout';
      path: '/checkout';
      fullPath: '/checkout';
      preLoaderRoute: typeof CheckoutRoute;
      parentRoute: RouteTreeRoot;
    };
    '/paypal/return': {
      id: '/paypal/return';
      path: '/paypal/return';
      fullPath: '/paypal/return';
      preLoaderRoute: typeof PayPalReturnRoute;
      parentRoute: RouteTreeRoot;
    };
    '/pay/$id': {
      id: '/pay/$id';
      path: '/pay/$id';
      fullPath: '/pay/$id';
      preLoaderRoute: typeof PayIdRoute;
      parentRoute: RouteTreeRoot;
    };
  }

  interface Register {
    router: Router<RouteTreeRoot>;
  }
}
