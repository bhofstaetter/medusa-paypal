// oxlint-disable-next-line @medusajs/zod-import-source -- Admin-Code läuft im Browser, @medusajs/framework ist dort nicht verfügbar
import { z } from 'zod';

const errorSchema = z.object({ message: z.string().optional() });

// Das Dashboard authentifiziert per Session-Cookie über dieselbe Origin (js-sdk client.js:60, dashboard hooks.js:163)
export async function requestJson<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: { 'Content-Type': 'application/json' },
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    // oxlint-disable-next-line @medusajs/use-medusa-error-not-generic-error -- Admin darf @medusajs/framework/utils nicht importieren (admin-no-medusa-utils-import)
    throw new Error(errorSchema.safeParse(body).data?.message ?? response.statusText);
  }
  return schema.parse(body);
}
