import { expect, it } from 'vitest';

import recordedBreakdowns from '../admin/__tests__/recorded-breakdowns.json';
import { breakdownOf, recordedBody, recordedCapture, recordedRefund } from '../providers/paypal/_testing';

it('the fee breakdowns of the admin tests are the ones PayPal sent in the recordings', () => {
  expect(recordedBreakdowns).toStrictEqual({
    capture: breakdownOf(recordedCapture('COMPLETED')),
    refund: breakdownOf(recordedRefund()),
    refundRest: breakdownOf(recordedBody('authorize-capture-refund', 'refund rest')),
  });
});
