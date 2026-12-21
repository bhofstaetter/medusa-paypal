import type { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils';
import { describe, expect, it } from 'vitest';

import { eventBusOf } from '../../paypal-reconciliation/_testing';
import type { Event } from '../../paypal-reconciliation/_testing';
import { paymentLinkCompletionErrorOf } from '../index';

type Graph = { entity: string; fields: string[]; filters: Record<string, unknown> };
type Session = { id: string; provider_id: string; status: string; data: Record<string, unknown> | null };

const access = { payment_collection_id: 'paycol_1', token: 'token-1' };

const sessionOf = (overrides: Partial<Session> = {}): Session => ({
  id: 'payses_1',
  provider_id: 'pp_paypal_paypal',
  status: 'error',
  data: { paypal_order_id: 'PAYPAL1', currency_code: 'EUR', amount: '10.50' },
  ...overrides,
});

function containerWith(sessions: Session[], collectionStatus = 'not_paid') {
  const events: Event[] = [];
  const collection = {
    id: 'paycol_1',
    status: collectionStatus,
    amount: 10.5,
    currency_code: 'eur',
    metadata: { payment_link_token: 'token-1' },
    order: { id: 'order_1' },
  };
  const query = {
    graph: ({ entity, filters }: Graph) => {
      if (entity === 'payment_collection') {
        return Promise.resolve({ data: filters['id'] === 'paycol_1' ? [collection] : [] });
      }
      return Promise.resolve({
        data:
          entity === 'payment_session' && filters['payment_collection_id'] === 'paycol_1'
            ? sessions.filter((session) => session.provider_id === filters['provider_id'])
            : [],
      });
    },
  };
  const services: Record<string, unknown> = {
    [ContainerRegistrationKeys.QUERY]: query,
    [Modules.EVENT_BUS]: eventBusOf(events, undefined),
    [ContainerRegistrationKeys.LOGGER]: { error: () => undefined },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stub fills only resolve
  const container = { resolve: (key: string) => services[key] } as unknown as MedusaContainer;
  const emitted = async () => {
    await new Promise((delivered) => setImmediate(delivered));
    return events;
  };
  return { container, emitted };
}

const notAuthorized = new MedusaError(MedusaError.Types.NOT_ALLOWED, 'Session was not authorized with the provider.');

describe('paymentLinkCompletionErrorOf', () => {
  it('sends no alert for a closed link', async () => {
    const { container, emitted } = containerWith([sessionOf()], 'completed');

    const error = await paymentLinkCompletionErrorOf(container, access, notAuthorized);

    expect(error).toMatchObject({ type: MedusaError.Types.CONFLICT });
    expect(await emitted()).toEqual([]);
  });

  it.each([
    ['a PayPal session that is still pending', [sessionOf({ status: 'pending' })]],
    ['a pending PayPal session without data', [sessionOf({ status: 'pending', data: null })]],
    ['no session', []],
  ])('keeps the error for %s', async (_name, sessions) => {
    const { container, emitted } = containerWith(sessions);

    expect(await paymentLinkCompletionErrorOf(container, access, notAuthorized)).toBe(notAuthorized);
    expect(await emitted()).toEqual([]);
  });

  it.each([
    ['a wrong token', new MedusaError(MedusaError.Types.NOT_FOUND, 'Payment link not found')],
    ['a closed link', new MedusaError(MedusaError.Types.CONFLICT, 'This payment link is not open for payment')],
    ['an unexpected failure', new Error('boom')],
  ])('keeps %s even when the PayPal session was declined', async (_name, original) => {
    const { container } = containerWith([sessionOf()]);

    expect(await paymentLinkCompletionErrorOf(container, access, original)).toBe(original);
  });

  it.each([
    ['completed', 'This payment link is not open for payment. Please reload the page.'],
    ['authorized', 'This payment link is not open for payment. Please reload the page.'],
    ['partially_captured', 'This payment link is partially paid. Please reload the page.'],
  ])('reports a link that became %s during the completion as a conflict', async (status, message) => {
    const { container } = containerWith([], status);

    const error = await paymentLinkCompletionErrorOf(container, access, new Error('duplicate payment'));

    expect(error).toMatchObject({ type: MedusaError.Types.CONFLICT, code: 'payment_link_conflict', message });
  });

  it('keeps the error of a wrong token even when the link is paid', async () => {
    const original = new MedusaError(MedusaError.Types.NOT_FOUND, 'Payment link not found');
    const { container } = containerWith([], 'completed');

    const error = await paymentLinkCompletionErrorOf(container, { ...access, token: 'wrong' }, original);

    expect(error).toBe(original);
  });
});
