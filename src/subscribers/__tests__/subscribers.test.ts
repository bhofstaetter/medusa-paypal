/* oxlint-disable @medusajs/subscriber-default-export-required, @medusajs/subscriber-config-export-required -- test file, not a subscriber; Medusa skips __tests__ */
import type { MedusaContainer } from '@medusajs/framework/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockPayPal } from '../../providers/paypal/_testing';
import { setup } from '../../workflows/paypal-notifications/_testing';
import {
  NOW,
  ORDER_PATH,
  authorizedOutsideHourlyWindows,
  voidedAtPayPal,
  outcomesOf,
  setup as reconciliationSetup,
} from '../../workflows/paypal-reconciliation/_testing';
import { config as paymentLinkConfig, default as paymentLinkCreated } from '../payment-link-created';
import { config as paypalAlertConfig, default as paypalAlert } from '../paypal-alert';
import paypalReconcileSession, { config } from '../paypal-reconcile-session';

afterEach(() => vi.unstubAllEnvs());

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- subscribers read only event and container
const argsOf = (data: object, container: MedusaContainer) => ({ event: { name: 'x', data }, container }) as never;

describe('subscribers', () => {
  it('listens to the events of the notifications', () => {
    expect([paymentLinkConfig.event, paypalAlertConfig.event]).toEqual(['payment_link.created', 'paypal.alert']);
  });

  it('mails the payment link with the STOREFRONT_URL of the process environment', async () => {
    vi.stubEnv('STOREFRONT_URL', 'https://shop.example');
    const { container, sent } = setup({
      order: [{ display_id: 7, email: 'buyer@example.com', currency_code: 'eur' }],
      payment_collection: [{ amount: 5, metadata: { payment_link_token: 'tok' } }],
    });

    await paymentLinkCreated(argsOf({ order_id: 'order_1', payment_collection_id: 'paycol_1' }, container));

    expect(sent.map(({ data }) => data?.['text'])).toEqual([
      expect.stringContaining('https://shop.example/pay/paycol_1'),
    ]);
  });

  it('mails the alert to the SHOP_ALERT_EMAIL of the process environment', async () => {
    vi.stubEnv('SHOP_ALERT_EMAIL', 'ops@example.com');
    const { container, sent } = setup();

    await paypalAlert(argsOf({ kind: 'capture-without-order', reference: 'payses_1', ids: {} }, container));

    expect(sent.map(({ channel, to }) => [channel, to])).toEqual([
      ['feed', ''],
      ['email', 'ops@example.com'],
    ]);
  });
});

describe('reconciliation on a webhook Medusa does not book', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('listens to the reconcile event of the provider', () => {
    expect(config.event).toBe('paypal.reconcile-session');
  });

  it('finds the session by a PayPal id when the event names no session, such as a refund Medusa made', async () => {
    const world = reconciliationSetup([authorizedOutsideHourlyWindows()], {});
    mockPayPal({ [ORDER_PATH]: voidedAtPayPal });

    const data = { session_ids: [], paypal_ids: ['REF1', 'AUTH1'] };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- subscribers read only event and container
    await paypalReconcileSession({
      event: { name: 'paypal.reconcile-session', data },
      container: world.container,
    } as never);

    expect(outcomesOf(world.logs)).toEqual(['authorization-lost-at-paypal']);
  });
});
