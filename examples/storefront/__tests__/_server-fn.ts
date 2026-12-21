import { createServerEntry } from '@tanstack/react-start/server';

type Handler = (input: { data: unknown }) => Promise<unknown>;

const inRequestOfCart1 = (run: () => Promise<unknown>) =>
  new Promise<unknown>((resolve) => {
    void createServerEntry({
      fetch: () => {
        resolve(run());
        return new Response();
      },
    }).fetch(new Request('http://storefront.test/_serverFn', { headers: { cookie: 'cart_id=cart_1' } }));
  });

const serverCall = (parse: (data: unknown) => unknown) => (handler: Handler) => (input?: { data: unknown }) =>
  inRequestOfCart1(async () => handler({ data: parse(input?.data) }));

export const createServerFn = () => ({
  handler: serverCall((data) => data),
  validator: (schema: { parse: (data: unknown) => unknown }) => ({
    handler: serverCall((data) => schema.parse(data)),
  }),
});
