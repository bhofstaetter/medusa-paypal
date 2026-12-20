// oxlint-disable-next-line @medusajs/zod-import-source -- admin code runs in the browser, @medusajs/framework is not available there
import { z } from 'zod';

const errorSchema = z.object({ message: z.string().optional() });

// The dashboard authenticates via session cookie over the same origin (js-sdk client.js:60, dashboard hooks.js:163)
// shortcut: fails with ADMIN_AUTH_TYPE=jwt (401, measured on 2.24.1: token in localStorage, no session); the dashboard
// exports neither its sdk nor its auth setting, upgrade when Medusa offers a public way to call the backend as it does
export async function requestJson<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: { 'Content-Type': 'application/json' },
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    // oxlint-disable-next-line @medusajs/use-medusa-error-not-generic-error -- admin must not import @medusajs/framework/utils (admin-no-medusa-utils-import)
    throw new Error(errorSchema.safeParse(body).data?.message ?? response.statusText);
  }
  return schema.parse(body);
}
