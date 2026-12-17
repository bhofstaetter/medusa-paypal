import { describe, expect, it } from 'vitest';

import { paypalAlertNotificationsOf } from '../lib/paypal-alert';

const alertOf = (kind: string) => ({ kind, reference: 'payses_1', ids: {} });

describe('alerts about authorizations that expire or stay open', () => {
  it.each(['authorization-uncaptured', 'authorization-expiring'])(
    'keys %s on its own so the earlier alert does not suppress the later',
    (kind) => {
      const keys = paypalAlertNotificationsOf(alertOf(kind), 'ops@example.com', 'de').map(
        ({ idempotency_key }) => idempotency_key,
      );

      expect(keys).toEqual([`paypal-alert:${kind}:payses_1:feed`, `paypal-alert:${kind}:payses_1:email`]);
    },
  );

  it('does not claim a void when the automatic void is switched off', () => {
    const [feed] = paypalAlertNotificationsOf(alertOf('authorization-void-disabled'), undefined, 'de');

    expect(String(feed?.data?.['description'])).toContain('der Abgleich hat nichts storniert');
  });
});
