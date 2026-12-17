import type { Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import {
  PayPalApiError,
  PayPalClient,
  errorMessageOf,
  isMedusaRefund,
  pathId,
  voidAuthorization,
} from '../../../providers/paypal/client';
import { emitPayPalAlert } from '../../paypal-checkout';
import { findPayPalSessionsByIds } from './sessions';
import { classifyTransactions, isExplainedBy, latestVersionsOf, sessionIdOf } from './transactions';
import type { SessionState, TransactionFinding, TransactionInfo } from './types';

type SearchPage = { transaction_details?: { transaction_info?: TransactionInfo }[]; total_pages?: number };

// Overlaps 24 runs: a transaction PayPal lists late, or a run that fails or is missed, is still read by a later run
export const TRANSACTION_WINDOW_MS = 24 * 60 * 60 * 1000;
const NOT_PERMITTED_KIND = 'transaction-search-not-permitted';
const FAILED_REFUND_STATUSES = new Set(['D', 'V']);

const rfc3339 = (date: Date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

async function alertNotPermitted(container: MedusaContainer, logger: Logger, error: PayPalApiError, now: Date) {
  logger.error(
    `[paypal] ALERT ${NOT_PERMITTED_KIND}: the PayPal app may not use Transaction Search, which reconciliation requires; enable "Transaction Search" for the REST app in the PayPal developer dashboard. Until then, changes at PayPal to payments older than 6 hours are found only by the weekly check (${errorMessageOf(error)})`,
  );
  // One alert per day while it lasts
  await emitPayPalAlert(container, { kind: NOT_PERMITTED_KIND, reference: now.toISOString().slice(0, 10), ids: {} });
}

async function searchTransactions(container: MedusaContainer, client: PayPalClient, now: Date) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const window = new URLSearchParams({
    start_date: rfc3339(new Date(now.getTime() - TRANSACTION_WINDOW_MS)),
    end_date: rfc3339(now),
    fields: 'transaction_info',
    balance_affecting_records_only: 'N',
    page_size: '500',
  });
  const transactions: TransactionInfo[] = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- pages sequentially, to spare PayPal rate limits
      const body = await client.request<SearchPage>(
        'transaction search',
        'GET',
        `/v1/reporting/transactions?${window}&page=${page}`,
      );
      transactions.push(...(body.transaction_details ?? []).flatMap(({ transaction_info }) => transaction_info ?? []));
      totalPages = body.total_pages ?? 1;
    } catch (error) {
      if (error instanceof PayPalApiError && error.httpStatus === 403) {
        // oxlint-disable-next-line no-await-in-loop -- ends the search
        await alertNotPermitted(container, logger, error, now);
        return transactions;
      }
      // A failed page does not hide the later ones; the next runs read it again
      logger.error(`[paypal] transaction-search failed for page ${page}: ${errorMessageOf(error)}`);
    }
  }
  return transactions;
}

// A Medusa refund carries no session id; the capture it refunds does
async function sessionIdsOfFailedMedusaRefunds(logger: Logger, client: PayPalClient, transactions: TransactionInfo[]) {
  const captureIds = transactions.flatMap((transaction) =>
    isMedusaRefund({ custom_id: transaction.custom_field }) &&
    FAILED_REFUND_STATUSES.has(transaction.transaction_status ?? '') &&
    transaction.paypal_reference_id
      ? [transaction.paypal_reference_id]
      : [],
  );
  const sessionIds: string[] = [];
  for (const captureId of new Set(captureIds)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- failed refunds are rare
      const capture = await client.request<{ custom_id?: string }>(
        'get capture',
        'GET',
        `/v2/payments/captures/${pathId('payment', captureId)}`,
      );
      sessionIds.push(...(capture.custom_id ? [capture.custom_id] : []));
    } catch (error) {
      logger.error(`[paypal] transaction-search failed for capture ${captureId}: ${errorMessageOf(error)}`);
    }
  }
  return sessionIds;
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

// Sessions whose PayPal transactions changed in the window in a way Medusa does not show yet
export async function changedSessionsOf(
  container: MedusaContainer,
  client: PayPalClient,
  now: Date,
  options: { autoVoid: boolean; unknownSessions: boolean },
): Promise<SessionState[]> {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const transactions = latestVersionsOf(await searchTransactions(container, client, now));
  const refundSessionIds = await sessionIdsOfFailedMedusaRefunds(logger, client, transactions);
  const sessionIds = [
    ...new Set([...transactions.flatMap((transaction) => sessionIdOf(transaction) ?? []), ...refundSessionIds]),
  ];
  let sessions: SessionState[];
  try {
    sessions = await findPayPalSessionsByIds(container.resolve(ContainerRegistrationKeys.QUERY), sessionIds);
  } catch (error) {
    logger.error(`[paypal] transaction-search failed: ${errorMessageOf(error)}`);
    return [];
  }
  const known = new Set(sessions.map(({ id }) => id));
  const findings = options.unknownSessions ? classifyTransactions(transactions, known, now) : [];
  for (const finding of findings) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- sequential, to spare PayPal rate limits and keep logs ordered
      await actOnTransactionFinding(container, logger, client, finding, options.autoVoid);
    } catch (error) {
      logger.error(
        `[paypal] transaction-search failed for transaction ${finding.transaction.transaction_id}: ${errorMessageOf(error)}`,
      );
    }
  }
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const changed = new Set(refundSessionIds);
  for (const transaction of transactions) {
    const session = byId.get(sessionIdOf(transaction) ?? '');
    if (session && !isExplainedBy(transaction, session)) {
      changed.add(session.id);
    }
  }
  return sessions.filter(({ id }) => changed.has(id));
}
