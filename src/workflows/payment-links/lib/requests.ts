import { MedusaError } from '@medusajs/framework/utils';
import { z } from '@medusajs/framework/zod';

// A missing token answers with 404 like a wrong one, even if it is only in the query
const TokenBody = z.strictObject({ token: z.string().default('') });
// The funding source is informational: a wrong one is checked and dropped later, it never refuses the payment
const CompletionBody = TokenBody.extend({ paypal_funding_source: z.string().optional().catch(undefined) });
const OrderBody = z.strictObject({ order_id: z.string().min(1) });

function parseOrReject<Schema extends z.ZodType>(schema: Schema, body: unknown): z.output<Schema> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, parsed.error.issues.map((issue) => issue.message).join('; '));
  }
  return parsed.data;
}

export const tokenOf = (body: unknown) => parseOrReject(TokenBody, body).token;
export const orderIdOf = (body: unknown) => parseOrReject(OrderBody, body).order_id;
export const completionOf = (body: unknown) => parseOrReject(CompletionBody, body);
