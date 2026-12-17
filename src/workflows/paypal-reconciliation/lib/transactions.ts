import { recordedRefundIdOf } from '../../../providers/paypal/client';
import { HEAL_AFTER_MS } from './classify';
import type { SessionState, TransactionFinding, TransactionInfo } from './types';

const SESSION_ID = /^payses_[0-9A-Za-z]+$/;
const AUTHORIZATION_EVENT_CODES = new Set(['T1300', 'T1301']);
const CAPTURE_EVENT_CODE = 'T0006';
const VOID_EVENT_CODES = new Set(['T1302', 'T9900']);
const REFUND_EVENT_CODE = 'T1107';
// Currency conversions accompany a payment or refund of the same session and change nothing
const CONVERSION_EVENT_CODE = /^T02/;
const OPEN_CAPTURE_STATUSES = new Set(['S', 'P']);

export const sessionIdOf = ({ custom_field }: TransactionInfo) =>
  custom_field !== undefined && SESSION_ID.test(custom_field) ? custom_field : undefined;

const isOlderThan = (since: string | Date | undefined, ageMs: number, now: Date) =>
  since !== undefined && now.getTime() - new Date(since).getTime() > ageMs;

// Transaction Search lists every state of a transaction at the time it changed; only the newest one is current
export function latestVersionsOf(transactions: TransactionInfo[]): TransactionInfo[] {
  const latest = new Map<string, TransactionInfo>();
  for (const transaction of transactions) {
    const known = latest.get(transaction.transaction_id);
    if (!known || (known.transaction_updated_date ?? '') <= (transaction.transaction_updated_date ?? '')) {
      latest.set(transaction.transaction_id, transaction);
    }
  }
  return [...latest.values()];
}

// True when Medusa already shows what the transaction says, so that reading the PayPal order can find nothing new
export function isExplainedBy(transaction: TransactionInfo, session: SessionState): boolean {
  const { payment } = session;
  const code = transaction.transaction_event_code ?? '';
  const status = transaction.transaction_status;
  const open = session.order_id !== null && !session.order_canceled && payment !== null && payment.canceled_at === null;
  if (CONVERSION_EVENT_CODE.test(code)) {
    return true;
  }
  if ((code === CAPTURE_EVENT_CODE || AUTHORIZATION_EVENT_CODES.has(code)) && status === 'S') {
    return (
      open &&
      payment.captured_at !== null &&
      payment.capture_rows.every(({ id }) => session.order_capture_ids.includes(id))
    );
  }
  if (AUTHORIZATION_EVENT_CODES.has(code) && status === 'P') {
    return open && payment.captured_at === null;
  }
  if (VOID_EVENT_CODES.has(code)) {
    return payment === null || payment.canceled_at !== null;
  }
  if (code === REFUND_EVENT_CODE && status === 'S') {
    // Refunds Medusa made are in the payment data; refunds made in PayPal and booked by the plugin are in the refund keys
    return (
      (payment?.refund_ids.includes(transaction.transaction_id) ||
        payment?.refund_keys.some((key) => recordedRefundIdOf(key) === transaction.transaction_id)) ??
      false
    );
  }
  return false;
}

// Transactions of sessions this database does not know (deleted, or of another shop or app on the same PayPal account)
export function classifyTransactions(
  transactions: TransactionInfo[],
  knownSessionIds: ReadonlySet<string>,
  now: Date,
): TransactionFinding[] {
  return transactions.flatMap((transaction): TransactionFinding[] => {
    const customField = sessionIdOf(transaction);
    if (customField === undefined || knownSessionIds.has(customField)) {
      return [];
    }
    const code = transaction.transaction_event_code ?? '';
    if (AUTHORIZATION_EVENT_CODES.has(code)) {
      return isOlderThan(transaction.transaction_initiation_date, HEAL_AFTER_MS, now)
        ? [{ kind: 'authorization-without-session', customField, transaction }]
        : [];
    }
    return code === CAPTURE_EVENT_CODE && OPEN_CAPTURE_STATUSES.has(transaction.transaction_status ?? '')
      ? [{ kind: 'capture-without-session', customField, transaction }]
      : [];
  });
}
