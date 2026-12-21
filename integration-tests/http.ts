import type { PaymentSessionDTO } from '@medusajs/framework/types';
import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

type RequestConfig = {
  headers?: Record<string, string>;
  validateStatus?: (status: number) => boolean;
  timeout?: number;
  signal?: AbortSignal;
};

const responseSchema = z.object({ status: z.number(), data: z.unknown() });

async function send(runnerApi: object, name: 'get' | 'post' | 'delete', args: unknown[]) {
  const method: unknown = Reflect.get(runnerApi, name);
  if (typeof method !== 'function') {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `The test runner's HTTP client has no ${name}`);
  }
  const sent: unknown = Reflect.apply(method, runnerApi, args);
  return responseSchema.parse(await sent);
}

export function apiOf(runnerApi: unknown) {
  if (typeof runnerApi !== 'object' || runnerApi === null) {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, 'The test runner passed no HTTP client');
  }
  return {
    get: (url: string, config?: RequestConfig) => send(runnerApi, 'get', [url, config]),
    post: (url: string, body?: unknown, config?: RequestConfig) => send(runnerApi, 'post', [url, body, config]),
    delete: (url: string, config?: RequestConfig) => send(runnerApi, 'delete', [url, config]),
  };
}

export type Api = ReturnType<typeof apiOf>;

export const idOnly = z.looseObject({ id: z.string() });
const sessionBody = z.looseObject({ id: z.string(), data: z.record(z.string(), z.unknown()) }) satisfies z.ZodType<
  Pick<PaymentSessionDTO, 'id' | 'data'>
>;
export const medusaErrorBody = z.looseObject({
  message: z.string(),
  code: z.string().optional(),
  type: z.string().optional(),
});
export const completionBody = z.looseObject({ type: z.string() });
export const orderBody = z.looseObject({ order: idOnly });
export const cartBody = z.looseObject({ cart: idOnly });
export const collectionId = z.looseObject({ payment_collection: idOnly });
export const paymentCollectionBody = z.looseObject({
  payment_collection: z.looseObject({ id: z.string(), payment_sessions: z.array(sessionBody) }),
});
export const paymentLinkBody = z.looseObject({
  payment_link: z.looseObject({ payment_collection_id: z.string(), url: z.string() }),
});
export const tokenBody = z.object({ token: z.string() });
