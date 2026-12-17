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
      createNotifications: async (notifications: CreateNotificationDTO[]) => {
        if (failure) {
          throw failure;
        }
        sent.push(...notifications);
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
      graph: async (query: { entity: string; filters: unknown }) => {
        queries.push(query);
        return { data: rows[query.entity] ?? [] };
      },
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake container fills only resolve
  const container = { resolve: (key: string) => registrations[key] } as MedusaContainer;
  return { container, sent, warnings, logs, queries };
}
