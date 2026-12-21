import type { z } from '@medusajs/framework/zod';
import { describe, expect, it } from 'vitest';

import * as schemas from '../lib/response-schemas';
import { recording, recordingNames } from './recorded';

const ORDER_READS: z.ZodType[] = [
  schemas.AuthorizableOrder,
  schemas.SettledOrder,
  schemas.RefusedOrder,
  schemas.CapturableOrder,
  schemas.CancelableOrder,
  schemas.ReleasableOrder,
  schemas.StatusOrder,
  schemas.MoneyHoldingOrder,
  schemas.UpdatableOrder,
  schemas.OrderStatus,
  schemas.HeldPaymentOrder,
  schemas.AbandonableOrder,
  schemas.OrderRefunds,
];

const READS: [RegExp, z.ZodType[]][] = [
  [/^POST \/v1\/oauth2\/token$/, [schemas.Token]],
  [/^POST \/v2\/checkout\/orders$/, [schemas.CreatedOrder]],
  [/^GET \/v2\/checkout\/orders\/\w+$/, ORDER_READS],
  [/^POST \/v2\/checkout\/orders\/\w+\/(authorize|capture)$/, [schemas.SettledOrder]],
  [/^GET \/v2\/payments\/authorizations\/\w+$/, [schemas.PaymentStatus]],
  [/^POST \/v2\/payments\/authorizations\/\w+\/reauthorize$/, [schemas.IdentifiedPayment]],
  [/^POST \/v2\/payments\/authorizations\/\w+\/capture$/, [schemas.SettledPayment]],
  [/^POST \/v2\/payments\/captures\/\w+\/refund$/, [schemas.RequestedRefund]],
  [/^GET \/v2\/payments\/refunds\/\w+$/, [schemas.FetchedRefund]],
  [/^POST \/v1\/notifications\/verify-webhook-signature$/, [schemas.Verification]],
];

const readAnswers = recordingNames().flatMap((name) =>
  recording(name).flatMap(({ name: step, request, response }) => {
    const call = `${request.method} ${request.path}`;
    const reads = READS.find(([route]) => route.test(call))?.[1] ?? [];
    const ok = response.status >= 200 && response.status < 300;
    return ok
      ? reads.map((schema, index): [string, z.ZodType, unknown] => [`${name} ${step} #${index}`, schema, response.body])
      : [];
  }),
);

describe('the schemas of the PayPal answers the plugin reads', () => {
  it('cover recorded answers', () => {
    expect(readAnswers.length).toBeGreaterThan(50);
  });

  it.each(readAnswers)('take %s as recorded, without dropping a field', (_name, schema, body) => {
    expect(schema.parse(body)).toStrictEqual(body);
  });
});
