import type { MedusaContainer, RemoteQueryFunction } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

export function recordedQueryOf(container: MedusaContainer) {
  const realQuery = container.resolve(ContainerRegistrationKeys.QUERY);
  const requests: object[] = [];
  const graph: RemoteQueryFunction['graph'] = async (queryOptions, options) => {
    requests.push(queryOptions);
    return options ? realQuery.graph(queryOptions, options) : realQuery.graph(queryOptions);
  };
  return { query: { graph }, requests };
}
