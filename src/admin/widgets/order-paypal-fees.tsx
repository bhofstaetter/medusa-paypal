import { defineWidgetConfig } from '@medusajs/admin-sdk';
import type { AdminOrder, DetailWidgetProps } from '@medusajs/framework/types';
import { Container, Text } from '@medusajs/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { moneyText } from '../lib/money-text';
import { requestJson } from '../lib/request-json';

const moneySchema = z.object({ currency_code: z.string(), value: z.string() });
const receivableSchema = z.object({
  gross_amount: moneySchema,
  paypal_fee: moneySchema.optional(),
  net_amount: moneySchema.optional(),
});
const payableSchema = z.object({ paypal_fee: moneySchema.optional().catch(undefined) });
const paymentSchema = z.object({
  id: z.string(),
  data: z
    .object({
      seller_receivable_breakdown: receivableSchema.optional().catch(undefined),
      seller_payable_breakdowns: z.record(z.string(), payableSchema).optional().catch(undefined),
      funding_source: z.string().optional().catch(undefined),
    })
    .nullish(),
});
const orderSchema = z.object({
  order: z.object({
    payment_collections: z.array(z.object({ payments: z.array(paymentSchema).optional() })).optional(),
  }),
});

type Money = z.infer<typeof moneySchema>;

function amountWithCurrency({ value, currency_code }: Money, language: string) {
  try {
    return moneyText(value, currency_code, language);
  } catch {
    // Intl throws RangeError for a malformed currency code; then show the raw value from PayPal
    return `${value} ${currency_code}`;
  }
}

const DetailRow = ({ label, value }: { label: string; value: string }) => (
  <div className="flex justify-between gap-x-4">
    <Text size="small" leading="compact" className="text-ui-fg-subtle">
      {label}
    </Text>
    <Text size="small" leading="compact">
      {value}
    </Text>
  </div>
);

const FeeRow = ({ label, money }: { label: string; money: Money }) => {
  const { i18n } = useTranslation();
  return <DetailRow label={label} value={amountWithCurrency(money, i18n.language)} />;
};

const OrderPaypalFees = ({ data: order }: DetailWidgetProps<AdminOrder>) => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.OrderPaypalFees');
  const { data, isError } = useQuery({
    queryKey: ['orders', 'detail', order.id, 'paypal-fees'],
    queryFn: () => requestJson(`/admin/orders/${order.id}?fields=*payment_collections.payments`, orderSchema),
  });

  if (isError) {
    return (
      <Container className="px-6 py-4">
        <Text size="small" leading="compact" className="text-ui-fg-error" role="alert">
          {t('loadFailed')}
        </Text>
      </Container>
    );
  }

  const payments = (data?.order.payment_collections ?? [])
    .flatMap(({ payments: collectionPayments }) => collectionPayments ?? [])
    .map(({ id, data: paymentData }) => ({
      id,
      fundingSource: paymentData?.funding_source,
      breakdown: paymentData?.seller_receivable_breakdown,
      refundFees: Object.entries(paymentData?.seller_payable_breakdowns ?? {}).flatMap(([refundId, { paypal_fee }]) =>
        paypal_fee ? [{ refundId, fee: paypal_fee }] : [],
      ),
    }))
    .filter(({ fundingSource, breakdown, refundFees }) => fundingSource || breakdown || refundFees.length > 0);
  if (payments.length === 0) {
    return null;
  }

  return (
    <Container className="flex flex-col gap-y-3 px-6 py-4">
      <Text size="small" leading="compact" weight="plus">
        {t('title')}
      </Text>
      {payments.map(({ id, fundingSource, breakdown, refundFees }) => (
        <div key={id} className="flex flex-col gap-y-1">
          {fundingSource ? <DetailRow label={t('fundingSource')} value={fundingSource} /> : null}
          {breakdown ? (
            <>
              <FeeRow label={t('gross')} money={breakdown.gross_amount} />
              {breakdown.paypal_fee ? <FeeRow label={t('fee')} money={breakdown.paypal_fee} /> : null}
              {breakdown.net_amount ? <FeeRow label={t('net')} money={breakdown.net_amount} /> : null}
            </>
          ) : null}
          {refundFees.map(({ refundId, fee }) => (
            <FeeRow key={refundId} label={t('refundedFee', { refundId })} money={fee} />
          ))}
        </div>
      ))}
    </Container>
  );
};

export const config = defineWidgetConfig({ zone: 'order.details.side' });

export default OrderPaypalFees;
