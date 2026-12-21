import type { Logger, MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { PayPalApiError, PayPalClient, errorMessageOf, pathId } from '../../../providers/paypal/client';
import { emitPayPalAlert } from '../../paypal-checkout';
import { findPayPalSessionsByIds, findPayPalSessionsByPayPalIds } from './sessions';
import { classifyTransactions, isExplainedBy, latestVersionsOf, sessionIdOf } from './transactions';
import type { SessionState, TransactionFinding, TransactionInfo } from './types';

type SearchPage = { transaction_details?: { transaction_info?: TransactionInfo }[]; total_pages?: number };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Read every run: a transaction PayPal lists late, or a run that fails or is missed for up to a week, is still read
export const TRANSACTION_WINDOW_MS = 7 * DAY_MS;
// Older transactions are read once a day, one slice per hour of the day: 24 slices of 7.5 days, so 180 days before the
// recent window (about 187 days before now); slices overlap by 1 hour
const HISTORY_SLICE_MS = 7.5 * DAY_MS;
const NOT_PERMITTED_KIND = 'transaction-search-not-permitted';

const rfc3339 = (date: Date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

export function searchWindowsOf(now: Date) {
  const recentStart = now.getTime() - TRANSACTION_WINDOW_MS;
  const slice = new Date(now).getUTCHours();
  const historyEnd = recentStart - slice * HISTORY_SLICE_MS;
  return [
    { start: new Date(recentStart), end: now },
    { start: new Date(historyEnd - HISTORY_SLICE_MS), end: new Date(historyEnd) },
  ];
}

async function alertNotPermitted(container: MedusaContainer, logger: Logger, error: PayPalApiError, now: Date) {
  logger.error(
    `[paypal] ALERT ${NOT_PERMITTED_KIND}: the PayPal app may not use Transaction Search, which reconciliation requires; enable "Transaction Search" for the REST app in the PayPal developer dashboard. Until then, changes at PayPal whose webhook is lost are found only by the weekly check (${errorMessageOf(error)})`,
  );
  // One alert per day while it lasts
  await emitPayPalAlert(container, { kind: NOT_PERMITTED_KIND, reference: now.toISOString().slice(0, 10), ids: {} });
}

class NotPermitted extends Error {}

// Shared by the hourly run and the admin status page, which reads the last day to prove the permission
export function searchPage(
  client: PayPalClient,
  { start, end }: ReturnType<typeof searchWindowsOf>[number],
  page: number,
  pageSize = 500,
) {
  const window = new URLSearchParams({
    start_date: rfc3339(start),
    end_date: rfc3339(end),
    fields: 'transaction_info',
    balance_affecting_records_only: 'N',
    page_size: String(pageSize),
  });
  return client.request<SearchPage>('transaction search', 'GET', `/v1/reporting/transactions?${window}&page=${page}`);
}

// How PayPal refuses an app without the Transaction Search permission
export const isSearchNotPermitted = (error: unknown): error is PayPalApiError =>
  error instanceof PayPalApiError && error.httpStatus === 403;

async function searchWindow(logger: Logger, client: PayPalClient, start: Date, end: Date) {
  const transactions: TransactionInfo[] = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- pages sequentially, to spare PayPal rate limits
      const body = await searchPage(client, { start, end }, page);
      transactions.push(...(body.transaction_details ?? []).flatMap(({ transaction_info }) => transaction_info ?? []));
      totalPages = body.total_pages ?? 1;
    } catch (error) {
      if (isSearchNotPermitted(error)) {
        throw new NotPermitted(errorMessageOf(error), { cause: error });
      }
      // A failed page does not hide the later ones; the next runs read it again
      logger.error(`[paypal] transaction-search failed for page ${page}: ${errorMessageOf(error)}`);
    }
  }
  return transactions;
}

async function searchTransactions(container: MedusaContainer, client: PayPalClient, now: Date) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const transactions: TransactionInfo[] = [];
  try {
    for (const { start, end } of searchWindowsOf(now)) {
      // oxlint-disable-next-line no-await-in-loop -- windows sequentially, to spare PayPal rate limits
      transactions.push(...(await searchWindow(logger, client, start, end)));
    }
  } catch (error) {
    if (!(error instanceof NotPermitted) || !(error.cause instanceof PayPalApiError)) {
      throw error;
    }
    await alertNotPermitted(container, logger, error.cause, now);
  }
  return transactions;
}

// Never voids: Transaction Search lists the whole PayPal account, also payments of other shops or apps on it
async function reportTransactionFinding(
  container: MedusaContainer,
  logger: Logger,
  client: PayPalClient,
  finding: TransactionFinding,
) {
  const { customField, transaction } = finding;
  const isAuthorization = finding.kind === 'authorization-without-session';
  if (isAuthorization) {
    const authorizationPath = `/v2/payments/authorizations/${pathId('payment', transaction.transaction_id)}`;
    const { status } = await client.request<{ status?: string }>('get authorization', 'GET', authorizationPath);
    if (status !== 'CREATED') {
      return;
    }
  }
  const reference = isAuthorization ? {} : { paypal_reference_id: transaction.paypal_reference_id };
  logger.error(
    `[paypal] ALERT transaction-search ${finding.kind} ${JSON.stringify({ custom_field: customField, transaction_id: transaction.transaction_id, ...reference, amount: transaction.transaction_amount })}`,
  );
  // Captures by session, as the reconciliation of a session names them; authorizations by their own id
  await emitPayPalAlert(container, {
    kind: finding.kind,
    reference: isAuthorization ? transaction.transaction_id : customField,
    ids: { transaction_id: transaction.transaction_id, ...reference, custom_field: customField },
    amount: transaction.transaction_amount,
  });
}

function sessionOf(
  transaction: TransactionInfo,
  byId: Map<string, SessionState>,
  byPayPalId: Map<string, SessionState>,
) {
  const sessionId = sessionIdOf(transaction);
  return sessionId === undefined ? byPayPalId.get(transaction.paypal_reference_id ?? '') : byId.get(sessionId);
}

// Sessions whose PayPal transactions changed in a way Medusa does not show yet
export async function changedSessionsOf(
  container: MedusaContainer,
  client: PayPalClient,
  now: Date,
): Promise<SessionState[]> {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const transactions = latestVersionsOf(await searchTransactions(container, client, now));
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const sessionIds = new Set(transactions.flatMap((transaction) => sessionIdOf(transaction) ?? []));
  // Rows without a session id, such as refunds Medusa made, name the capture, authorization or order they belong to
  const paypalIds = new Set(
    transactions.flatMap((transaction) =>
      sessionIdOf(transaction) === undefined && transaction.paypal_reference_id
        ? [transaction.paypal_reference_id]
        : [],
    ),
  );
  let byId: Map<string, SessionState>;
  let byPayPalId: Map<string, SessionState>;
  try {
    const sessions = await findPayPalSessionsByIds(query, [...sessionIds]);
    byId = new Map(sessions.map((session) => [session.id, session]));
    const referenced = await findPayPalSessionsByPayPalIds(query, [...paypalIds]);
    byPayPalId = new Map(referenced.flatMap((session) => session.paypal_ids.map((id) => [id, session])));
  } catch (error) {
    logger.error(`[paypal] transaction-search failed: ${errorMessageOf(error)}`);
    return [];
  }
  for (const finding of classifyTransactions(transactions, new Set(byId.keys()), now)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- sequential, to spare PayPal rate limits and keep logs ordered
      await reportTransactionFinding(container, logger, client, finding);
    } catch (error) {
      logger.error(
        `[paypal] transaction-search failed for transaction ${finding.transaction.transaction_id}: ${errorMessageOf(error)}`,
      );
    }
  }
  const changed = new Map<string, SessionState>();
  for (const transaction of transactions) {
    const session = sessionOf(transaction, byId, byPayPalId);
    if (session && !isExplainedBy(transaction, session)) {
      changed.set(session.id, session);
    }
  }
  return [...changed.values()];
}
