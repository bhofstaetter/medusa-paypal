import type { CreateNotificationDTO, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils';

type Row = Record<string, unknown>;

export function setup(rows: Record<string, Row[]> = {}, failure?: Error) {
  const sent: CreateNotificationDTO[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  const queries: { entity: string; filters: unknown }[] = [];
  const registrations: Record<string, unknown> = {
    [Modules.NOTIFICATION]: {
      createNotifications: (notifications: CreateNotificationDTO[]) => {
        if (failure) {
          return Promise.reject(failure);
        }
        sent.push(...notifications);
        return Promise.resolve();
      },
    },
    [ContainerRegistrationKeys.LOGGER]: {
      info: (message: string) => logs.push(message),
      error: (message: string) => logs.push(message),
      warn: (message: string) => {
        warnings.push(message);
        logs.push(message);
      },
    },
    [ContainerRegistrationKeys.QUERY]: {
      graph: (query: { entity: string; filters: unknown }) => {
        queries.push(query);
        return Promise.resolve({ data: rows[query.entity] ?? [] });
      },
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container fills only resolve
  const container = { resolve: (key: string) => registrations[key] } as MedusaContainer;
  return { container, sent, warnings, logs, queries };
}
