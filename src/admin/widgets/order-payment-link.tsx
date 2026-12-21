import { defineWidgetConfig } from '@medusajs/admin-sdk';
import type { AdminOrder, DetailWidgetProps } from '@medusajs/framework/types';
import { Button, Container, Text, toast, usePrompt } from '@medusajs/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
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

type PaymentPanelProps = { title: string; amount: string; hint: string; children: ReactNode };

const PaymentPanel = ({ title, amount, hint, children }: PaymentPanelProps) => (
  <Container className="flex flex-col gap-y-3 px-6 py-4">
    <Text size="small" leading="compact" weight="plus">
      {title}
    </Text>
    <Text size="small" leading="compact">
      {amount}
    </Text>
    <Text size="small" leading="compact" className="text-ui-fg-subtle">
      {hint}
    </Text>
    {children}
  </Container>
);

type StuckPaymentProps = {
  payment: NonNullable<z.infer<typeof stuckPaymentSchema>['stuck_payment']>;
  money: (amount: number | string, currencyCode: string) => string;
  prompt: ReturnType<typeof usePrompt>;
  abandon: (paymentCollectionId: string) => void;
  isAbandoning: boolean;
};

const StuckPayment = ({ payment, money, prompt, abandon, isAbandoning }: StuckPaymentProps) => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.OrderPaymentLink');
  const confirmAbandon = async () => {
    const confirmed = await prompt({
      title: t('abandonTitle'),
      description: t('abandonDescription', { amount: money(payment.amount, payment.currency_code) }),
      confirmText: t('abandon'),
      cancelText: t('cancel'),
    });
    if (confirmed) {
      abandon(payment.payment_collection_id);
    }
  };

  return (
    <PaymentPanel title={t('stuckTitle')} amount={money(payment.amount, payment.currency_code)} hint={t('stuckHint')}>
      <Button size="small" variant="secondary" isLoading={isAbandoning} onClick={() => void confirmAbandon()}>
        {t('abandon')}
      </Button>
    </PaymentPanel>
  );
};

const LoadFailed = () => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.OrderPaymentLink');
  return (
    <Container className="px-6 py-4">
      <Text size="small" leading="compact" className="text-ui-fg-error" role="alert">
        {t('loadFailed')}
      </Text>
    </Container>
  );
};

type OpenPaymentProps = {
  amount: string;
  isCreating: boolean;
  onCreate: () => void;
  link: z.infer<typeof paymentLinkSchema> | undefined;
};

const OpenPayment = ({ amount, isCreating, onCreate, link }: OpenPaymentProps) => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.OrderPaymentLink');
  return (
    <PaymentPanel title={t('openTitle')} amount={amount} hint={t('openHint')}>
      <Button size="small" isLoading={isCreating} onClick={onCreate}>
        {t('create')}
      </Button>
      {link ? (
        <Text size="small" leading="compact" className="break-all select-all">
          {link.payment_link.url}
        </Text>
      ) : null}
    </PaymentPanel>
  );
};

type PaymentLinkActionsProps = {
  orderId: string;
  isError: boolean;
  stuckPayment: z.infer<typeof stuckPaymentSchema>['stuck_payment'] | undefined;
  open: ReturnType<typeof openPaymentCollectionOf>;
};

const PaymentLinkActions = ({ orderId, isError, stuckPayment, open }: PaymentLinkActionsProps) => {
  const { t, i18n } = useTranslation('bhofstaetter-medusa-paypal.OrderPaymentLink');
  const money = (amount: number | string, currencyCode: string) => moneyText(amount, currencyCode, i18n.language);
  const queryClient = useQueryClient();
  const prompt = usePrompt();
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
  const createLink = useMutation({
    mutationFn: () =>
      requestJson('/admin/payment-links', paymentLinkSchema, {
        method: 'POST',
        body: JSON.stringify({ order_id: orderId }),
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

  if (isError) {
    return <LoadFailed />;
  }
  if (stuckPayment) {
    return (
      <StuckPayment
        payment={stuckPayment}
        money={money}
        prompt={prompt}
        abandon={abandonPayment.mutate}
        isAbandoning={abandonPayment.isPending}
      />
    );
  }
  if (!open) {
    return null;
  }

  return (
    <OpenPayment
      amount={money(open.amount, open.currency_code)}
      isCreating={createLink.isPending}
      onCreate={() => createLink.mutate()}
      link={createLink.data}
    />
  );
};

const OrderPaymentLink = ({ data: order }: DetailWidgetProps<AdminOrder>) => {
  const { data, isError } = useQuery({
    queryKey: ['orders', 'detail', order.id, 'payment-collections'],
    queryFn: () => requestJson(`/admin/orders/${order.id}?fields=*payment_collections`, orderSchema),
  });
  const { data: stuck } = useQuery({
    queryKey: ['orders', 'detail', order.id, 'stuck-link-payment'],
    queryFn: () => requestJson(`/admin/payment-links?order_id=${order.id}`, stuckPaymentSchema),
  });

  return (
    <PaymentLinkActions
      orderId={order.id}
      isError={isError}
      stuckPayment={stuck?.stuck_payment}
      open={openPaymentCollectionOf(data?.order.payment_collections)}
    />
  );
};

export const config = defineWidgetConfig({ zone: 'order.details.side' });

export default OrderPaymentLink;
