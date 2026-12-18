import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordedBody } from '../../../providers/paypal/__tests__/recorded';
import { disputeOutcomeOf } from '../../../providers/paypal/__tests__/unrecordable';
import {
  ENV,
  HOURS_AGO,
  NOW,
  outcomesOf,
  paymentRow,
  paymentStateOf,
  sessionRow,
  sessionStateOf,
  setup,
  withOrder,
} from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { classify, refundsToRecordOf } from '../lib/classify';
import type { PayPalOrderState } from '../lib/types';

// The order of a captured payment after the buyer opened a dispute, as PayPal showed it (recording dispute-hold): the
// capture is PENDING with reason BUYER_COMPLAINT and PayPal lists the money it holds back as a PENDING refund
const disputed = (): PayPalOrderState => recordedBody('dispute-hold', 'get order after dispute');
const unitOf = (order: PayPalOrderState) => order.purchase_units?.[0];
const withPayments = (payments: object): PayPalOrderState => {
  const order = disputed();
  return { ...order, purchase_units: [{ ...unitOf(order), payments }] };
};
const disputedPayments = () => unitOf(disputed())?.payments ?? {};
const [disputedCapture] = disputedPayments().captures ?? [];
const [hold] = disputedPayments().refunds ?? [];
// A refund Medusa sent and PayPal has not completed yet, next to the dispute hold
const medusaPending = {
  ...hold,
  id: 'REF2',
  custom_id: 'medusa-refund.refund_1',
  amount: { currency_code: 'GBP', value: '1.00' },
};

const captured = paymentStateOf({ currency_code: 'gbp', captured_at: HOURS_AGO(4) });

describe('classify a disputed capture', () => {
  it.each<[string, PayPalOrderState, ReturnType<typeof paymentStateOf>, string[]]>([
    ['the disputed order of a captured payment', disputed(), captured, []],
    [
      'a pending refund Medusa made beside the dispute hold',
      withPayments({ captures: [disputedCapture], refunds: [hold, medusaPending] }),
      captured,
      ['refund-not-recorded'],
    ],
    [
      'a pending refund made in PayPal without a dispute',
      withPayments({ captures: disputeOutcomeOf('SELLER').captures, refunds: [hold] }),
      captured,
      ['refund-not-recorded'],
    ],
    ['the dispute won by the seller', withPayments(disputeOutcomeOf('SELLER')), captured, []],
    ['the dispute won by the buyer', withPayments(disputeOutcomeOf('BUYER')), captured, ['refund-not-recorded']],
  ])('%s', (_name, order, payment, findings) => {
    expect(classify(sessionStateOf({ payment }), order, NOW)).toEqual(findings);
  });

  it('books nothing for the dispute hold, and the refund once the buyer has won', () => {
    const session = sessionStateOf({ payment: captured });
    const won = withPayments(disputeOutcomeOf('BUYER'));

    expect([refundsToRecordOf(session, disputed()), refundsToRecordOf(session, won)]).toEqual([
      [],
      won.purchase_units?.[0]?.payments?.refunds?.filter(({ status }) => status === 'COMPLETED'),
    ]);
  });
});

describe('reconcilePayPalPayments with a disputed capture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('raises no alert and books no refund', async () => {
    const payment = paymentRow({ currency_code: 'gbp', captured_at: HOURS_AGO(4).toISOString() });
    const { container, logs, events, fetchStub } = setup([sessionRow({ payment, ...withOrder })], {
      ORDER1: disputed(),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({ outcomes: outcomesOf(logs), events }).toEqual({ outcomes: [], events: [] });
  });
});
