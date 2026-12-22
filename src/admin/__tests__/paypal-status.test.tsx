// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PayPalStatusPage, { config } from '../routes/settings/paypal/page';
import { adminI18nIn } from './admin-i18n';

const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();

// The answer of GET /admin/paypal/status (src/workflows/paypal-reconciliation/lib/status.ts)
const status = (overrides: object = {}) => ({
  checked_at: '2026-01-10T12:00:00.000Z',
  settings: {
    client_id: 'cid',
    webhook_id: 'WH1',
    environment: 'production',
    auto_capture: false,
    retrieve_fields: ['payer.email_address', 'payer.name'],
    brand_name: null,
    soft_descriptor: 'SHOP',
    disable_funding: null,
    return_url: null,
    cancel_url: null,
  },
  credentials: { state: 'ok' },
  webhook: {
    state: 'failed',
    url: 'https://shop.example/hooks/payment/paypal_paypal',
    subscribed: ['CHECKOUT.ORDER.APPROVED'],
    missing: ['PAYMENT.CAPTURE.REFUNDED', 'CUSTOMER.DISPUTE.CREATED'],
  },
  transaction_search: { state: 'failed', reason: 'PayPal transaction search failed: 403 NOT_AUTHORIZED (debug id d1)' },
  last_reconciliation: { state: 'unknown', reason: 'no run recorded' },
  ...overrides,
});

const renderPage = (language = 'de') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nextProvider i18n={adminI18nIn(language)}>
      <QueryClientProvider client={client}>
        <PayPalStatusPage />
      </QueryClientProvider>
    </I18nextProvider>,
  );
};

// The row of a check: its label, the state named in words, and its details
const rowText = async (label: string) => (await screen.findByText(label)).parentElement?.parentElement?.textContent;

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('PayPal status page', () => {
  it('appears as "PayPal" in the settings', () => {
    expect(config).toMatchObject({ label: 'PayPal' });
  });

  it('trägt den Titel auch, solange die Prüfung läuft', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    renderPage();

    expect(screen.getByRole('heading', { name: 'PayPal-Status' })).toBeTruthy();
  });

  it('zeigt den Webhook als unbekannt, wenn PayPal nicht gefragt werden konnte', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json(status({ webhook: { state: 'unknown', reason: 'no PayPal access token' } }))),
    );
    renderPage();

    expect(await rowText('Webhook')).toBe('WebhookUnbekanntno PayPal access token');
  });

  it('zeigt jede Prüfung mit ihrem Zustand in Worten, Grund und Details', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(status())));
    renderPage();

    expect({
      environment: (await screen.findByText('Umgebung')).parentElement?.textContent,
      credentials: await rowText('Zugangsdaten'),
      webhook: await rowText('Webhook'),
      search: await rowText('Transaction Search'),
      lastRun: await rowText('Letzter Abgleich'),
      path: fetchMock.mock.calls[0]?.[0],
    }).toStrictEqual({
      environment: 'Umgebungproduction',
      credentials: 'ZugangsdatenOK',
      webhook:
        'WebhookFehlerURL: https://shop.example/hooks/payment/paypal_paypalFehlende Ereignisse: PAYMENT.CAPTURE.REFUNDED, CUSTOMER.DISPUTE.CREATED',
      search: 'Transaction SearchFehlerPayPal transaction search failed: 403 NOT_AUTHORIZED (debug id d1)',
      lastRun: 'Letzter AbgleichUnbekanntno run recorded',
      path: '/admin/paypal/status',
    });
  });

  it('shows the settings in effect, lists joined and unset ones as a dash', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(status())));
    renderPage('en');

    const settings = within((await screen.findByText('Settings')).parentElement ?? document.body);
    expect(
      settings.getAllByRole('term').map((term) => `${term.textContent}=${term.nextElementSibling?.textContent}`),
    ).toStrictEqual([
      'client_id=cid',
      'webhook_id=WH1',
      'environment=production',
      'auto_capture=false',
      'retrieve_fields=payer.email_address, payer.name',
      'brand_name=–',
      'soft_descriptor=SHOP',
      'disable_funding=–',
      'return_url=–',
      'cancel_url=–',
    ]);
  });

  it('names the state of a webhook without missing events and the time of the last run in English', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        Response.json(
          status({
            webhook: { state: 'ok', url: 'https://shop.example/hook', subscribed: [], missing: [] },
            last_reconciliation: { state: 'failed', at: '2026-01-10T11:00:00.000Z' },
          }),
        ),
      ),
    );
    renderPage('en');

    expect([await rowText('Webhook'), await rowText('Last reconciliation')]).toStrictEqual([
      'WebhookOKURL: https://shop.example/hook',
      `Last reconciliationFailedStarted ${new Date('2026-01-10T11:00:00.000Z').toLocaleString('en')}`,
    ]);
    expect(
      screen.getByText(
        `Checked ${new Date('2026-01-10T12:00:00.000Z').toLocaleString('en')}. Reloading asks PayPal again only after 60 seconds.`,
      ),
    ).toBeDefined();
  });

  it('meldet einen Ladefehler als Alert', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ message: 'Unauthorized' }, { status: 401 })));
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Der PayPal-Status konnte nicht geladen werden. Bitte lade die Seite neu.',
    );
  });
});
