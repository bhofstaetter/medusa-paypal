import type { z } from '@medusajs/framework/zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  brokenAt,
  mockPayPal,
  recordedBody,
  recording,
  recordingNames,
  stringMatching,
} from '../../../providers/paypal/_testing';
import { PayPalClient } from '../../../providers/paypal/client';
import { ENV, NOW, authorization, paypalOrder, sessionRow, setup } from '../_testing';
import { reconcilePayPalPayments } from '../index';
import { AuthorizationStatus, PayPalOrderState, SearchPage, Webhook } from '../lib/types';
import { webhookSubscriptionOf } from '../lib/webhook-subscription';

const INVALID = { httpStatus: 200, paypalIssues: ['INVALID_RESPONSE_BODY'] };

describe('reconciliation with a PayPal answer that does not have the shape it reads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('voids nothing and logs the session when the order lists an authorization without id', async () => {
    const orphan = paypalOrder({ authorizations: [authorization('CREATED')] });
    const authorizationId = ['purchase_units', 0, 'payments', 'authorizations', 0, 'id'];
    const { container, logs, requests, fetchStub } = setup([sessionRow()], {
      ORDER1: brokenAt(orphan, authorizationId),
    });
    vi.stubGlobal('fetch', fetchStub);

    await reconcilePayPalPayments(container, ENV);

    expect({
      logs,
      posts: requests.filter(({ method, url }) => method === 'POST' && !url.endsWith('/v1/oauth2/token')),
    }).toEqual({
      logs: [
        stringMatching(/^error \[paypal\] reconciliation failed for session payses_1: .* 200 INVALID_RESPONSE_BODY/),
      ],
      posts: [],
    });
  });

  it('fails the webhook lookup when an event type has no name', async () => {
    const webhook = brokenAt(recordedBody('webhook-lookup', 'get webhook'), ['event_types', 0, 'name']);
    mockPayPal({ 'GET /v1/notifications/webhooks/WH1': { body: webhook } }, { specChecked: false });

    await expect(webhookSubscriptionOf(new PayPalClient('id', 'secret', 'sandbox'), 'WH1')).rejects.toMatchObject(
      INVALID,
    );
  });
});

const READS: [RegExp, z.ZodType][] = [
  [/^GET \/v2\/checkout\/orders\/\w+$/, PayPalOrderState],
  [/^GET \/v2\/payments\/authorizations\/\w+$/, AuthorizationStatus],
  [/^GET \/v1\/reporting\/transactions\?/, SearchPage],
  [/^GET \/v1\/notifications\/webhooks\/\w+$/, Webhook],
];

const readAnswers = recordingNames().flatMap((name) =>
  recording(name).flatMap(({ name: step, request, response }): [string, z.ZodType, unknown][] => {
    const schema = READS.find(([route]) => route.test(`${request.method} ${request.path}`))?.[1];
    const ok = response.status >= 200 && response.status < 300;
    return schema && ok ? [[`${name} ${step}`, schema, response.body]] : [];
  }),
);

describe('the schemas of the PayPal answers reconciliation reads', () => {
  it('cover recorded answers', () => {
    expect(readAnswers.length).toBeGreaterThan(20);
  });

  it.each(readAnswers)('take %s as recorded, without dropping a field', (_name, schema, body) => {
    expect(schema.parse(body)).toStrictEqual(body);
  });
});
