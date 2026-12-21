import { describe, expect, it } from 'vitest';

import { handledEventTypes } from '../../../providers/paypal/_testing';
import { REQUIRED_WEBHOOK_EVENTS } from '../lib/webhook-subscription';

// Handled by the plugin, deliberately not required of the webhook
const NOT_REQUIRED: Record<string, string> = {
  // Payments v2 (what Orders v2 uses) has capture status DECLINED and event PAYMENT.CAPTURE.DECLINED, no DENIED;
  // PayPal's event list files DENIED under Payments v1 and Marketplaces. Kept handled in case PayPal sends it.
  'PAYMENT.CAPTURE.DENIED': 'Payments v1 event, PayPal sends DECLINED for Orders v2',
  // Legacy duplicate of CUSTOMER.DISPUTE.CREATED, which is required
  'RISK.DISPUTE.CREATED': 'duplicates CUSTOMER.DISPUTE.CREATED',
};

describe('required webhook events', () => {
  const HANDLED_EVENT_TYPES = handledEventTypes();

  it('name every event the plugin handles, except the listed ones', () => {
    const unrequired = [...HANDLED_EVENT_TYPES].filter(
      (type) => !REQUIRED_WEBHOOK_EVENTS.includes(type) && !(type in NOT_REQUIRED),
    );
    expect(unrequired).toEqual([]);
  });

  it('keep no stale exception', () => {
    for (const type of Object.keys(NOT_REQUIRED)) {
      expect(HANDLED_EVENT_TYPES.has(type) && !REQUIRED_WEBHOOK_EVENTS.includes(type)).toBe(true);
    }
  });
});
