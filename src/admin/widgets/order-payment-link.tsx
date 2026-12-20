import { defineWidgetConfig } from '@medusajs/admin-sdk';
import type { AdminOrder, DetailWidgetProps } from '@medusajs/framework/types';
import { Button, Container, Text, toast, usePrompt } from '@medusajs/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { moneyText } from '../lib/money-text';
import { openPaymentCollectionOf } from '../lib/open-payment-collection';
import { requestJson } from '../lib/request-json';

const paymentLinkSchema = z.object({ payment_link: z.object({ url: z.string() }) });
const orderSchema = z.object({
  order: z.object({
    payment_collections: z
      .array(z.object({ status: z.string(), amount: z.union([z.number(), z.string()]), currency_code: z.string() }))
      .optional(),
  }),
});
const stuckPaymentSchema = z.object({
  stuck_payment: z
    .object({ payment_collection_id: z.string(), amount: z.number(), currency_code: z.string() })
    .nullable(),
});

const OrderPaymentLink = ({ data: order }: DetailWidgetProps<AdminOrder>) => {
  const { t, i18n } = useTranslation('bhofstaetter-medusa-paypal.OrderPaymentLink');
  const money = (amount: number | string, currencyCode: string) => moneyText(amount, currencyCode, i18n.language);
  const queryClient = useQueryClient();
  const prompt = usePrompt();
  const { data, isError } = useQuery({
    queryKey: ['orders', 'detail', order.id, 'payment-collections'],
    queryFn: () => requestJson(`/admin/orders/${order.id}?fields=*payment_collections`, orderSchema),
  });
  const { data: stuck } = useQuery({
    queryKey: ['orders', 'detail', order.id, 'stuck-link-payment'],
    queryFn: () => requestJson(`/admin/payment-links?order_id=${order.id}`, stuckPaymentSchema),
  });
  const stuckPayment = stuck?.stuck_payment;
  const abandonPayment = useMutation({
    mutationFn: (paymentCollectionId: string) =>
      requestJson(`/admin/payment-links/${paymentCollectionId}/abandon`, z.object({}).loose(), { method: 'POST' }),
    onSuccess: async () => {
      toast.success(t('abandoned'));
      // All queries: the order page reads keys ['orders'] does not prefix (preview) and keys the dashboard does not
      // export (payment-collection); importing @medusajs/dashboard/hooks would bundle a second copy into the plugin
      await queryClient.invalidateQueries();
    },
    onError: (error) => toast.error(error.message),
  });
  const confirmAbandon = async (payment: NonNullable<typeof stuckPayment>) => {
    const confirmed = await prompt({
      title: t('abandonTitle'),
      description: t('abandonDescription', { amount: money(payment.amount, payment.currency_code) }),
      confirmText: t('abandon'),
      cancelText: t('cancel'),
    });
    if (confirmed) {
      abandonPayment.mutate(payment.payment_collection_id);
    }
  };
  const createLink = useMutation({
    mutationFn: () =>
      requestJson('/admin/payment-links', paymentLinkSchema, {
        method: 'POST',
        body: JSON.stringify({ order_id: order.id }),
      }),
    onSuccess: async ({ payment_link }) => {
      try {
        await navigator.clipboard.writeText(payment_link.url);
        toast.success(t('copied'));
      } catch {
        toast.info(t('createdCopyBelow'));
      }
    },
    onError: (error) => toast.error(t('createFailed'), { description: error.message }),
  });

  const open = openPaymentCollectionOf(data?.order.payment_collections);
  if (isError) {
    return (
      <Container className="px-6 py-4">
        <Text size="small" leading="compact" className="text-ui-fg-error" role="alert">
          {t('loadFailed')}
        </Text>
      </Container>
    );
  }
  if (stuckPayment) {
    return (
      <Container className="flex flex-col gap-y-3 px-6 py-4">
        <Text size="small" leading="compact" weight="plus">
          {t('stuckTitle')}
        </Text>
        <Text size="small" leading="compact">
          {money(stuckPayment.amount, stuckPayment.currency_code)}
        </Text>
        <Text size="small" leading="compact" className="text-ui-fg-subtle">
          {t('stuckHint')}
        </Text>
        <Button
          size="small"
          variant="secondary"
          isLoading={abandonPayment.isPending}
          onClick={() => void confirmAbandon(stuckPayment)}
        >
          {t('abandon')}
        </Button>
      </Container>
    );
  }
  if (!open) {
    return null;
  }

  return (
    <Container className="flex flex-col gap-y-3 px-6 py-4">
      <Text size="small" leading="compact" weight="plus">
        {t('openTitle')}
      </Text>
      <Text size="small" leading="compact">
        {money(open.amount, open.currency_code)}
      </Text>
      <Text size="small" leading="compact" className="text-ui-fg-subtle">
        {t('openHint')}
      </Text>
      <Button size="small" isLoading={createLink.isPending} onClick={() => createLink.mutate()}>
        {t('create')}
      </Button>
      {createLink.data ? (
        <Text size="small" leading="compact" className="break-all select-all">
          {createLink.data.payment_link.url}
        </Text>
      ) : null}
    </Container>
  );
};

export const config = defineWidgetConfig({ zone: 'order.details.side' });

export default OrderPaymentLink;
