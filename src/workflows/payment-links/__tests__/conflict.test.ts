import { MedusaError } from '@medusajs/framework/utils';
import { describe, expect, it, vi } from 'vitest';

import {
  answerPaymentLinkConflict,
  paymentLinkBusy,
  paymentLinkConflict,
  paymentLinkConflictBodyOf,
  paymentLinkRefusal,
} from '../lib/conflict';

const BUSY_BODY = {
  code: 'payment_link_busy',
  type: 'conflict',
  message: 'This payment link is being processed by another request. Please reload the page in a moment.',
};

describe('paymentLinkConflictBodyOf', () => {
  it('turns an own conflict into a body with the shop message', () => {
    expect(paymentLinkConflictBodyOf(paymentLinkConflict('Link closed'))).toEqual({
      code: 'payment_link_conflict',
      type: 'conflict',
      message: 'Link closed. Please reload the page.',
    });
  });

  it('passes the text of a refusal on unchanged', () => {
    expect(paymentLinkConflictBodyOf(paymentLinkRefusal('Die Zahlung ist noch gültig.'))).toEqual({
      code: 'payment_link_conflict',
      type: 'conflict',
      message: 'Die Zahlung ist noch gültig.',
    });
  });

  it('answers a busy link with the busy body, worded as the caller wants', () => {
    expect(paymentLinkConflictBodyOf(paymentLinkBusy())).toEqual(BUSY_BODY);
    expect(paymentLinkConflictBodyOf(paymentLinkBusy(), 'Bitte gleich erneut versuchen.')).toEqual({
      ...BUSY_BODY,
      message: 'Bitte gleich erneut versuchen.',
    });
  });

  it.each([
    ['another error type', new MedusaError(MedusaError.Types.NOT_ALLOWED, 'no', 'payment_link_conflict')],
    ['a plain error', new Error('boom')],
    ['an object without a message', {}],
    ['a conflict with a foreign code', new MedusaError(MedusaError.Types.CONFLICT, 'x', 'other')],
    ['a lock text of Medusa, which only the lock step turns into a busy link', new Error('"x" is already locked.')],
  ])('leaves %s to Medusa', (_name, error) => {
    expect(paymentLinkConflictBodyOf(error)).toBeUndefined();
  });
});

function fakes() {
  const info = vi.fn<(message: string) => void>();
  const json = vi.fn<(body: object) => void>();
  const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
  return { info, json, status, logger: { info }, res: { status } };
}

describe('answerPaymentLinkConflict', () => {
  it('answers 409 with the body and logs the message at info level like the Medusa handler', () => {
    const { info, json, status, logger, res } = fakes();

    const answered = answerPaymentLinkConflict(logger, res, paymentLinkConflict('Link closed'));

    expect({ answered, status: status.mock.calls, body: json.mock.calls, logged: info.mock.calls }).toEqual({
      answered: true,
      status: [[409]],
      body: [[{ code: 'payment_link_conflict', type: 'conflict', message: 'Link closed. Please reload the page.' }]],
      logged: [['Link closed. Please reload the page.']],
    });
  });

  it('does not answer other errors', () => {
    const { json, logger, res } = fakes();

    expect({ answered: answerPaymentLinkConflict(logger, res, new Error('boom')), body: json.mock.calls }).toEqual({
      answered: false,
      body: [],
    });
  });
});
