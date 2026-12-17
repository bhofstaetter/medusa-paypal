import { HEAL_AFTER_MS } from './classify';
import { UNPAID_LOOKBACK_MS } from './sessions';
import type { KnownSession, TransactionFinding, TransactionInfo } from './types';

const SESSION_ID = /^payses_[0-9A-Za-z]+$/;
const AUTHORIZATION_EVENT_CODES = new Set(['T1300', 'T1301']);
const CAPTURE_EVENT_CODE = 'T0006';
const CAPTURE_KINDS: ReadonlyMap<
  string,
  Exclude<TransactionFinding['kind'], 'authorization-without-session'>
> = new Map([
  ['S', 'capture-without-order'],
  ['P', 'payment-pending-without-order'],
]);

export const sessionIdOf = ({ custom_field }: TransactionInfo) =>
  custom_field !== undefined && SESSION_ID.test(custom_field) ? custom_field : undefined;

const isOlderThan = (since: string | Date | undefined, ageMs: number, now: Date) =>
  since !== undefined && now.getTime() - new Date(since).getTime() > ageMs;

export function classifyTransactions(
  transactions: TransactionInfo[],
  sessions: ReadonlyMap<string, KnownSession>,
  now: Date,
): TransactionFinding[] {
  return transactions.flatMap((transaction): TransactionFinding[] => {
    const customField = sessionIdOf(transaction);
    if (customField === undefined) {
      return [];
    }
    const session = sessions.get(customField);
    const code = transaction.transaction_event_code ?? '';
    const orphanedAuthorization =
      AUTHORIZATION_EVENT_CODES.has(code) &&
      session === undefined &&
      isOlderThan(transaction.transaction_initiation_date, HEAL_AFTER_MS, now);
    const unseenByLocalReconciliation =
      session === undefined || (session.order_id === null && isOlderThan(session.created_at, UNPAID_LOOKBACK_MS, now));
    const captureKind = CAPTURE_KINDS.get(transaction.transaction_status ?? '');
    const orphanedCapture = code === CAPTURE_EVENT_CODE && captureKind !== undefined && unseenByLocalReconciliation;
    if (orphanedAuthorization) {
      return [{ kind: 'authorization-without-session', customField, transaction }];
    }
    return orphanedCapture ? [{ kind: captureKind, customField, transaction }] : [];
  });
}
