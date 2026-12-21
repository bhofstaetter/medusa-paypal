import { defineRouteConfig } from '@medusajs/admin-sdk';
import { Container, Heading, StatusBadge, Text } from '@medusajs/ui';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { requestJson } from '../../../lib/request-json';

const checkSchema = z.object({ state: z.enum(['ok', 'failed', 'unknown']), reason: z.string().optional() });
const statusSchema = z.object({
  checked_at: z.string(),
  settings: z.record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string()), z.null()])),
  credentials: checkSchema,
  webhook: checkSchema.extend({ url: z.string().optional(), missing: z.array(z.string()).optional() }),
  transaction_search: checkSchema,
  last_reconciliation: checkSchema.extend({ at: z.string().optional() }),
});

type Check = z.infer<typeof checkSchema>;

// The badge also names the state, so that it does not rest on colour alone
const COLORS = { ok: 'green', failed: 'red', unknown: 'grey' } as const;

function settingText(value: string | boolean | string[] | null = null) {
  if (value === null) {
    return '–';
  }
  return Array.isArray(value) ? value.join(', ') : String(value);
}

const Detail = ({ children }: { children: ReactNode }) => (
  <Text size="small" leading="compact" className="text-ui-fg-subtle">
    {children}
  </Text>
);

const CheckRow = ({ label, check, children }: { label: string; check: Check; children?: ReactNode }) => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.PayPalStatus');
  return (
    <div className="flex flex-col gap-y-1 px-6 py-4">
      <div className="flex items-center justify-between gap-x-4">
        <Text size="small" leading="compact" weight="plus">
          {label}
        </Text>
        <StatusBadge color={COLORS[check.state]}>{t(check.state)}</StatusBadge>
      </div>
      {check.reason ? <Detail>{check.reason}</Detail> : null}
      {children}
    </div>
  );
};

const StatusDetails = ({ data }: { data: z.infer<typeof statusSchema> }) => {
  const { t, i18n } = useTranslation('bhofstaetter-medusa-paypal.PayPalStatus');
  const timeText = (iso: string) => new Date(iso).toLocaleString(i18n.language);

  return (
    <>
      <div className="flex items-center justify-between gap-x-4 px-6 py-4">
        <Text size="small" leading="compact" weight="plus">
          {t('environment')}
        </Text>
        <Text size="small" leading="compact">
          {settingText(data.settings['environment'])}
        </Text>
      </div>
      <CheckRow label={t('credentials')} check={data.credentials} />
      <CheckRow label={t('webhook')} check={data.webhook}>
        {data.webhook.url ? <Detail>{t('webhookUrl', { url: data.webhook.url })}</Detail> : null}
        {data.webhook.missing?.length ? (
          <Detail>{t('missingEvents', { events: data.webhook.missing.join(', ') })}</Detail>
        ) : null}
      </CheckRow>
      <CheckRow label={t('transactionSearch')} check={data.transaction_search} />
      <CheckRow label={t('lastReconciliation')} check={data.last_reconciliation}>
        {data.last_reconciliation.at ? (
          <Detail>{t('lastRunAt', { at: timeText(data.last_reconciliation.at) })}</Detail>
        ) : null}
      </CheckRow>
      <div className="flex flex-col gap-y-2 px-6 py-4">
        <Heading level="h2">{t('settings')}</Heading>
        <dl className="flex flex-col gap-y-1">
          {Object.entries(data.settings).map(([key, value]) => (
            <div key={key} className="flex justify-between gap-x-4">
              <Text asChild size="small" leading="compact" className="text-ui-fg-subtle">
                <dt>{key}</dt>
              </Text>
              <Text asChild size="small" leading="compact" className="break-all text-right">
                <dd>{settingText(value)}</dd>
              </Text>
            </div>
          ))}
        </dl>
      </div>
      <div className="px-6 py-4">
        <Detail>{t('checkedAt', { at: timeText(data.checked_at) })}</Detail>
      </div>
    </>
  );
};

const PayPalStatus = () => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.PayPalStatus');
  const { data, isError } = useQuery({
    queryKey: ['paypal-status'],
    queryFn: () => requestJson('/admin/paypal/status', statusSchema),
  });

  return (
    <>
      {isError ? (
        <Text size="small" leading="compact" className="text-ui-fg-error px-6 py-4" role="alert">
          {t('loadFailed')}
        </Text>
      ) : null}
      {data ? <StatusDetails data={data} /> : null}
    </>
  );
};

const PayPalStatusPage = () => {
  const { t } = useTranslation('bhofstaetter-medusa-paypal.PayPalStatus');

  return (
    <Container className="divide-y p-0">
      <div className="px-6 py-4">
        <Heading>{t('title')}</Heading>
      </div>
      <PayPalStatus />
    </Container>
  );
};

export const config = defineRouteConfig({ label: 'PayPal' });

export default PayPalStatusPage;
