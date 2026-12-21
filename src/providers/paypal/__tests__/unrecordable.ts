// PayPal answers the sandbox cannot be made to send for an order of ours. They are the only hand-written PayPal payloads
// in the tests; each starts from a recorded answer of the same object and changes only what the state changes.
import { MedusaError } from '@medusajs/framework/utils';

import {
  breakdownOf,
  isRecordedAuthorizationStatus,
  isRecordedCaptureStatus,
  isRecordedOrderStatus,
  recordedAuthorization,
  recordedBody,
  recordedCapture,
  recordedEvent,
  recordedOrder,
  recordedRefund,
  recordedTransaction,
} from './recorded';

type Payment = Record<string, unknown>;

// Voiding the only authorization leaves the order COMPLETED in the sandbox (void-authorization, F10); VOIDED and SAVED
// orders need flows the plugin does not start (vaulting, voiding the order itself)
const ORDER_STATES: Record<string, Payment> = {
  VOIDED: { status: 'VOIDED' },
  SAVED: { status: 'SAVED' },
  SOMETHING_NEW: { status: 'SOMETHING_NEW' },
};

// PENDING (eCheck, review, receiving preference), DECLINED and FAILED captures need a funding source or a risk decision
// the sandbox buyer does not offer (F, H case 14: not provokable). status_details as in PayPal's simulator samples.
const CAPTURE_STATES: Record<string, Payment> = {
  PENDING: { status: 'PENDING', status_details: statusDetailsOf('PAYMENT.CAPTURE.PENDING') },
  DECLINED: { status: 'DECLINED' },
  FAILED: { status: 'FAILED' },
  // Values PayPal may add later; the plugin must not treat them as paid
  SOMETHING_NEW: { status: 'SOMETHING_NEW' },
};

// PENDING and DENIED authorizations come from PayPal's risk review, which the sandbox does not trigger on request;
// EXPIRED needs 29 days of waiting
const AUTHORIZATION_STATES: Record<string, Payment> = {
  PENDING: { status: 'PENDING', status_details: { reason: 'PENDING_REVIEW' } },
  DENIED: { status: 'DENIED' },
  EXPIRED: { status: 'EXPIRED' },
  PARTIALLY_CAPTURED: { status: 'PARTIALLY_CAPTURED' },
  SOMETHING_NEW: { status: 'SOMETHING_NEW' },
};

// Refunds stay PENDING or end FAILED/CANCELLED only for eCheck-funded or blocked balances, not in the sandbox
const REFUND_STATES: Record<string, Payment> = {
  PENDING: { status: 'PENDING', status_details: { reason: 'ECHECK' } },
  FAILED: { status: 'FAILED' },
  CANCELLED: { status: 'CANCELLED' },
};

function statusDetailsOf(eventType: string): unknown {
  return recordedEvent(eventType).resource['status_details'];
}

function stateOf(states: Record<string, Payment>, kind: string, status: string): Payment {
  const state = states[status];
  if (!state) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `No recorded or unrecordable PayPal ${kind} with status ${status}`,
    );
  }
  return state;
}

export const orderOf = (status: string) =>
  isRecordedOrderStatus(status)
    ? recordedOrder(status)
    : { ...recordedOrder('APPROVED'), ...stateOf(ORDER_STATES, 'order', status) };

export const captureOf = (status: string): Payment =>
  isRecordedCaptureStatus(status)
    ? recordedCapture(status)
    : // unsettled captures carry no fees
      { ...captureWithoutBreakdown(), ...stateOf(CAPTURE_STATES, 'capture', status) };

export const authorizationOf = (status: string): Payment =>
  isRecordedAuthorizationStatus(status)
    ? recordedAuthorization(status)
    : { ...recordedAuthorization('CREATED'), ...stateOf(AUTHORIZATION_STATES, 'authorization', status) };

export const refundOf = (status = 'COMPLETED'): Payment =>
  status === 'COMPLETED' ? recordedRefund() : { ...recordedRefund(), ...stateOf(REFUND_STATES, 'refund', status) };

// PayPal leaves seller_receivable_breakdown out while a capture is not settled (PENDING) and when it cannot be computed;
// a COMPLETED capture in the sandbox always carries it
export function captureWithoutBreakdown(): Payment {
  const { seller_receivable_breakdown: _fees, ...capture } = captureOf('COMPLETED');
  return capture;
}

// PayPal leaves seller_payable_breakdown out of a refund it has not settled (PENDING); a COMPLETED refund in the sandbox
// always carries it
export function refundWithoutBreakdown(): Payment {
  const { seller_payable_breakdown: _fees, ...refund } = refundOf();
  return refund;
}

type DisputedOrder = { purchase_units: { payments: { captures: Payment[]; refunds: Payment[] } }[] };

// How a dispute ends cannot be recorded on request. Both ends start from the recorded disputed order (dispute-hold).
// In the buyer's favour, as seen live after the merchant accepted the claim: the capture is REFUNDED, the hold FAILED
// and a new refund of the whole capture COMPLETED. In the seller's favour (unobserved) PayPal cancels the hold and the
// capture completes again.
export function disputeOutcomeOf(winner: 'BUYER' | 'SELLER') {
  const [unit] = recordedBody<DisputedOrder>('dispute-hold', 'get order after dispute').purchase_units;
  const [{ status_details: _complaint, ...capture } = {}] = unit?.payments.captures ?? [];
  const [hold = {}] = unit?.payments.refunds ?? [];
  return winner === 'BUYER'
    ? {
        captures: [{ ...capture, status: 'REFUNDED' }],
        refunds: [
          { ...hold, status: 'FAILED' },
          { ...hold, id: 'REF2', status: 'COMPLETED', amount: capture.amount },
        ],
      }
    : { captures: [{ ...capture, status: 'COMPLETED' }], refunds: [{ ...hold, status: 'CANCELLED' }] };
}

// A genuine signature check needs the transmission headers of a real delivery to a public URL; the sandbox answers
// FAILURE (recorded in webhook-events-simulated) for anything else
export const VERIFIED = { verification_status: 'SUCCESS' };

// Transaction Search refused for an app without the permission, as PayPal answered an app without the reporting scope
// (403; seen live, debug id replaced). The recorder's app has the permission and the mock header does not reach the
// reporting API.
export const TRANSACTION_SEARCH_NOT_PERMITTED = {
  name: 'NOT_AUTHORIZED',
  message: 'Authorization failed due to insufficient permissions.',
  debug_id: 'debug1',
  details: [
    {
      issue: 'NOT_AUTHORIZED',
      description: 'Authorization failed due to insufficient permissions.',
    },
  ],
};

// The sandbox merchant receives in the currency of the order; a conversion needs a merchant without that currency balance
export const convertedReceivableBreakdown = {
  ...breakdownOf(recordedCapture('COMPLETED')),
  receivable_amount: { currency_code: 'USD', value: '10.60' },
  exchange_rate: { source_currency: 'EUR', target_currency: 'USD', value: '1.08' },
};

// Error answers for statuses and issues PayPal sends only on its own failures (5xx, 429, 401 on an expired token) or
// that the mock header does not reach; recorded refusals are in the recordings
export function errorBody(name: string, ...issues: string[]) {
  return {
    name,
    message: name,
    debug_id: 'debug1',
    ...(issues.length > 0 ? { details: issues.map((issue) => ({ issue })) } : {}),
  };
}

// Transaction Search rows the sandbox account has not listed, by event code and status, and why
const UNRECORDED_TRANSACTIONS: Record<string, string> = {
  'T0006 P': 'pending capture, needs an eCheck or a payment under review',
  'T0006 D': 'denied capture, a risk decision the sandbox does not make on request',
  'T0006 V': 'reversed capture, needs a dispute',
  'T1106 S': 'payment reversal, needs a chargeback',
  'T1300 D': 'denied authorization, a risk decision the sandbox does not make on request',
  'T1107 D': 'denied refund, a risk decision the sandbox does not make on request',
  'T1107 P': 'pending refund, needs an eCheck funded payment',
  'T1301 P': 'open reauthorization, needs an authorization past its 3-day honor period',
  'T1301 S': 'reauthorization, needs an authorization past its 3-day honor period',
};

const REMOVED = Symbol('removed');

function fieldOf(node: unknown, key: string | number): unknown {
  return typeof node === 'object' && node !== null ? Reflect.get(node, key) : undefined;
}

// Broken answers cannot be provoked in the sandbox; each changes a recorded answer at exactly one field
export function brokenAt<T>(body: T, path: (string | number)[], value: unknown = REMOVED): T {
  const copy = structuredClone(body);
  const key = path.at(-1) ?? '';
  const parent = path.slice(0, -1).reduce<unknown>(fieldOf, copy);
  if (typeof parent !== 'object' || parent === null || !Reflect.has(parent, key)) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, `The answer has no field ${path.join('.')}`);
  }
  if (value === REMOVED) {
    Reflect.deleteProperty(parent, key);
  } else {
    Reflect.set(parent, key, value);
  }
  return copy;
}

export function transactionOf(code: string, status: string): Record<string, unknown> {
  const recorded = recordedTransaction(code, status);
  if (recorded) {
    return recorded;
  }
  if (!UNRECORDED_TRANSACTIONS[`${code} ${status}`]) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `No recorded or unrecordable Transaction Search row ${code} ${status}`,
    );
  }
  const base = recordedTransaction(code, 'S') ?? recordedTransaction('T0006', 'S');
  return { ...base, transaction_event_code: code, transaction_status: status };
}
