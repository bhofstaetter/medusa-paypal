// oxlint-disable-next-line @medusajs/zod-import-source -- admin code runs in the browser, @medusajs/framework is not available there
import { z } from 'zod';

const errorSchema = z.object({ message: z.string().optional() });

function backendUrlOf(path: string): string {
  const backendUrl = typeof __BACKEND_URL__ === 'undefined' ? '' : __BACKEND_URL__;
  if (backendUrl === '' || backendUrl === '/') {
    return path;
  }
  const { origin, pathname } = new URL(backendUrl);
  // The second URL() throws on the origin "null" of a URL without http://, such as localhost:9000
  return new URL(origin).origin + pathname.replace(/\/$/, '') + path;
}

function dashboardLogin(): Required<Pick<RequestInit, 'credentials'>> & { headers?: { Authorization: string } } {
  if (typeof __AUTH_TYPE__ === 'undefined' || __AUTH_TYPE__ === 'session') {
    return { credentials: 'include' };
  }
  const storageKey = typeof __JWT_TOKEN_STORAGE_KEY__ === 'undefined' ? '' : __JWT_TOKEN_STORAGE_KEY__;
  const token = localStorage.getItem(storageKey || 'medusa_auth_token');
  return { credentials: 'omit', ...(token && { headers: { Authorization: `Bearer ${token}` } }) };
}

export async function requestJson<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const { credentials, headers } = dashboardLogin();
  const response = await fetch(backendUrlOf(path), {
    credentials,
    ...init,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    // oxlint-disable-next-line @medusajs/use-medusa-error-not-generic-error -- admin must not import @medusajs/framework/utils (admin-no-medusa-utils-import)
    throw new Error(errorSchema.safeParse(body).data?.message ?? response.statusText);
  }
  return schema.parse(body);
}
