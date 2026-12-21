import { notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';

import { medusa } from './medusa';

type PaymentLinkResponse = {
  payment_link: {
    order_display_id: number;
    currency_code: string;
    amount: number;
    status: 'open' | 'paid' | 'partially_paid';
  };
};

export type PaymentLinkConflict = 'alreadyPaid' | 'busy' | 'partiallyPaid';

const linkSchema = z.object({ id: z.string().min(1), token: z.string().min(1) });

const paypalSessionSchema = z.object({
  paypal_order_id: z.string().min(1),
  intent: z.enum(['AUTHORIZE', 'CAPTURE']),
  disable_funding: z.array(z.string()).optional(),
});

const pathOf = (id: string, rest = '') => `/store/payment-links/${encodeURIComponent(id)}${rest}`;

const errorStatusOf = (error: unknown) => (error instanceof Error && 'status' in error ? error.status : undefined);

// Medusa's JS SDK passes on only the message of the error body, not the code
function conflictOf(error: unknown): PaymentLinkConflict {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('partially paid')) return 'partiallyPaid';
  const isPaid = message.includes('not open for payment') || message.includes('already completed the payment');
  return isPaid ? 'alreadyPaid' : 'busy';
}

export const paymentLinkTokenOf = (hash: string) => new URLSearchParams(hash.replace(/^#/, '')).get('token') ?? '';

export const getPaymentLink = createServerFn({ method: 'POST' })
  .validator(linkSchema)
  .handler(async ({ data }) => {
    try {
      const { payment_link } = await medusa().client.fetch<PaymentLinkResponse>(pathOf(data.id), {
        headers: { 'x-payment-link-token': data.token },
      });
      return { ...payment_link, paypalClientId: process.env.PAYPAL_CLIENT_ID ?? '' };
    } catch (error) {
      if (errorStatusOf(error) === 404) notFound({ throw: true });
      throw error;
    }
  });

export const startPaymentLinkPayPal = createServerFn({ method: 'POST' })
  .validator(linkSchema)
  .handler(async ({ data }) => {
    try {
      const session = await medusa().client.fetch(pathOf(data.id, '/paypal'), {
        method: 'POST',
        body: { token: data.token },
      });
      const parsed = paypalSessionSchema.parse(session);
      return {
        paypalOrderId: parsed.paypal_order_id,
        intent: parsed.intent,
        ...(parsed.disable_funding && { disableFunding: parsed.disable_funding }),
      };
    } catch (error) {
      const status = errorStatusOf(error);
      if (status === 404) notFound({ throw: true });
      if (status === 409) return conflictOf(error);
      throw error;
    }
  });

export const completePaymentLink = createServerFn({ method: 'POST' })
  .validator(linkSchema.extend({ fundingSource: z.string().optional() }))
  .handler(async ({ data }) => {
    try {
      await medusa().client.fetch(pathOf(data.id, '/complete'), {
        method: 'POST',
        body: { token: data.token, paypal_funding_source: data.fundingSource },
      });
      return 'paid';
    } catch (error) {
      const status = errorStatusOf(error);
      if (status === 404) notFound({ throw: true });
      if (status === 409) return conflictOf(error);
      if (status === 422) return 'restart';
      if (status === 400) return 'unconfirmed';
      throw error;
    }
  });
