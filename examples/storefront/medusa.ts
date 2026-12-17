// oxlint-disable-next-line import/no-unassigned-import -- marker: TanStack Start aborts the client build as soon as the module ends up there
import '@tanstack/react-start/server-only';
import Medusa from '@medusajs/js-sdk';

let client: Medusa | undefined;

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} fehlt`);
  return value;
}

export function medusa() {
  client ??= new Medusa({
    baseUrl: requireEnv('MEDUSA_BACKEND_URL'),
    publishableKey: requireEnv('MEDUSA_PUBLISHABLE_KEY'),
  });
  return client;
}
