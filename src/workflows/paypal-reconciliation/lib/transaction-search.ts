import type { Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  PayPalApiError,
  PayPalClient,
  errorMessageOf,
  pathId,
  voidAuthorization,
} from '../../../providers/paypal/client';
import { emitPayPalAlert } from '../../paypal-checkout';
import { LOOKBACK_MS, findKnownSessions } from './sessions';
import { classifyTransactions, sessionIdOf } from './transactions';
import type { TransactionFinding, TransactionInfo } from './types';

type SearchPage = { transaction_details?: { transaction_info?: TransactionInfo }[]; total_pages?: number };

const rfc3339 = (date: Date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

async function searchTransactions(client: PayPalClient, now: Date) {
  const window = new URLSearchParams({
    start_date: rfc3339(new Date(now.getTime() - LOOKBACK_MS)),
    end_date: rfc3339(now),
    fields: 'transaction_info',
    balance_affecting_records_only: 'N',
    page_size: '500',
  });
  const transactions: TransactionInfo[] = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    // oxlint-disable-next-line no-await-in-loop -- Seiten nacheinander, um PayPal-Ratenlimits zu schonen
    const body = await client.request<SearchPage>(
      'transaction search',
      'GET',
      `/v1/reporting/transactions?${window}&page=${page}`,
    );
    transactions.push(...(body.transaction_details ?? []).flatMap(({ transaction_info }) => transaction_info ?? []));
    totalPages = body.total_pages ?? 1;
  }
  return transactions;
}

async function actOnTransactionFinding(
  container: MedusaContainer,
  logger: Logger,
  client: PayPalClient,
  finding: TransactionFinding,
  autoVoid: boolean,
) {
  const { customField, transaction } = finding;
  if (finding.kind !== 'authorization-without-session') {
    logger.error(
      `[paypal] ALERT transaction-search ${finding.kind} ${JSON.stringify({
        custom_field: customField,
        transaction_id: transaction.transaction_id,
        paypal_reference_id: transaction.paypal_reference_id,
        amount: transaction.transaction_amount,
      })}`,
    );
    await emitPayPalAlert(container, {
      kind: finding.kind,
      reference: customField,
      ids: {
        transaction_id: transaction.transaction_id,
        paypal_reference_id: transaction.paypal_reference_id,
        custom_field: customField,
      },
      amount: transaction.transaction_amount,
    });
    return;
  }
  const authorizationPath = `/v2/payments/authorizations/${pathId('payment', transaction.transaction_id)}`;
  const { status } = await client.request<{ status?: string }>('get authorization', 'GET', authorizationPath);
  if (status !== 'CREATED') {
    return;
  }
  if (!autoVoid) {
    logger.error(
      `[paypal] ALERT transaction-search authorization-void-disabled ${JSON.stringify({ custom_field: customField, transaction_id: transaction.transaction_id })}: no Medusa session exists, PAYPAL_RECONCILIATION_AUTO_VOID=false keeps the authorization`,
    );
    await emitPayPalAlert(container, {
      kind: 'authorization-void-disabled',
      reference: transaction.transaction_id,
      ids: { transaction_id: transaction.transaction_id, custom_field: customField },
      amount: transaction.transaction_amount,
    });
    return;
  }
  await voidAuthorization(client, customField, transaction.transaction_id);
  logger.info(
    `[paypal] transaction-search voided authorization ${transaction.transaction_id} of ${customField}: no Medusa session exists`,
  );
  await emitPayPalAlert(container, {
    kind: finding.kind,
    reference: transaction.transaction_id,
    ids: { transaction_id: transaction.transaction_id, custom_field: customField },
    amount: transaction.transaction_amount,
  });
}

export async function reconcileTransactionSearch(
  container: MedusaContainer,
  client: PayPalClient,
  now: Date,
  autoVoid: boolean,
) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  try {
    const transactions = await searchTransactions(client, now);
    const sessionIds = [...new Set(transactions.flatMap((transaction) => sessionIdOf(transaction) ?? []))];
    const sessions =
      sessionIds.length === 0
        ? new Map()
        : await findKnownSessions(container.resolve(ContainerRegistrationKeys.QUERY), sessionIds);
    for (const finding of classifyTransactions(transactions, sessions, now)) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- nacheinander, um PayPal-Ratenlimits zu schonen und Logs geordnet zu halten
        await actOnTransactionFinding(container, logger, client, finding, autoVoid);
      } catch (error) {
        logger.error(
          `[paypal] transaction-search failed for transaction ${finding.transaction.transaction_id}: ${errorMessageOf(error)}`,
        );
      }
    }
  } catch (error) {
    if (error instanceof PayPalApiError && error.httpStatus === 403) {
      logger.warn(
        '[paypal] Transaction Search not permitted for this PayPal app; enable it in the PayPal developer dashboard, continuing without it',
      );
    } else {
      logger.error(`[paypal] transaction-search failed: ${errorMessageOf(error)}`);
    }
  }
}
