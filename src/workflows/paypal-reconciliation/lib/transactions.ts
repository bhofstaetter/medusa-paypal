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

function openPaymentOf({ order_id, order_canceled, payment }: SessionState) {
  return order_id !== null && !order_canceled && payment !== null && payment.canceled_at === null ? payment : null;
}

function isCompletedPaymentEvent(code: string, status: string | undefined) {
  return (code === CAPTURE_EVENT_CODE || AUTHORIZATION_EVENT_CODES.has(code)) && status === 'S';
}

function isCaptureBooked(session: SessionState) {
  const payment = openPaymentOf(session);
  return (
    payment !== null &&
    payment.captured_at !== null &&
    payment.capture_rows.every(({ id }) => session.order_capture_ids.includes(id))
  );
}

function isAuthorizationBooked(session: SessionState) {
  const payment = openPaymentOf(session);
  return payment !== null && payment.captured_at === null;
}

function isVoidBooked(payment: SessionState['payment']) {
  return payment === null || payment.canceled_at !== null;
}

function isRefundMadeByMedusa(transaction: TransactionInfo, payment: SessionState['payment']) {
  return payment?.refund_ids.includes(transaction.transaction_id);
}

function isRefundBookedByPlugin(transaction: TransactionInfo, payment: SessionState['payment']) {
  return payment?.refund_keys.some((key) => recordedRefundIdOf(key) === transaction.transaction_id);
}

function isRefundBooked(transaction: TransactionInfo, payment: SessionState['payment']) {
  return (isRefundMadeByMedusa(transaction, payment) || isRefundBookedByPlugin(transaction, payment)) ?? false;
}

export function isAlreadyBookedInMedusa(transaction: TransactionInfo, session: SessionState): boolean {
  const code = transaction.transaction_event_code ?? '';
  const status = transaction.transaction_status;
  if (CONVERSION_EVENT_CODE.test(code)) {
    return true;
  }
  if (isCompletedPaymentEvent(code, status)) {
    return isCaptureBooked(session);
  }
  if (AUTHORIZATION_EVENT_CODES.has(code) && status === 'P') {
    return isAuthorizationBooked(session);
  }
  if (VOID_EVENT_CODES.has(code)) {
    return isVoidBooked(session.payment);
  }
  if (code === REFUND_EVENT_CODE && status === 'S') {
    return isRefundBooked(transaction, session.payment);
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
