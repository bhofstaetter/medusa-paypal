import { Toaster } from '@medusajs/ui';
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OrderPaymentLink, { config } from '../widgets/order-payment-link';
import { adminI18nIn } from './admin-i18n';

type Collection = { status: string; amount: number; currency_code: string };
type Reply = { status?: number; statusText?: string; body: unknown };

const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const copied: string[] = [];
const clipboard = { denied: false };

const reply = ({ status = 200, statusText = '', body }: Reply) =>
  Promise.resolve(Response.json(body, { status, statusText }));

const NO_STUCK_PAYMENT: Reply = { body: { stuck_payment: null } };
const stuckPayment: Reply = {
  body: { stuck_payment: { payment_collection_id: 'paycol_1', amount: 100, currency_code: 'eur' } },
};

const stubBackend = (collections: Collection[], linkReply?: Reply, stuckReply: Reply = NO_STUCK_PAYMENT) =>
  fetchMock.mockImplementation((path, init) => {
    if (path.startsWith('/admin/payment-links?order_id=')) {
      return reply(stuckReply);
    }
    return reply(
      path.startsWith('/admin/payment-links')
        ? ((init?.method === 'POST' ? linkReply : undefined) ?? { body: {} })
        : { body: { order: { payment_collections: collections } } },
    );
  });

const renderWidget = (language = 'de') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The widget reads only the id of the order
  const order = { id: 'order_1' } as Parameters<typeof OrderPaymentLink>[0]['data'];
  render(
    <I18nextProvider i18n={adminI18nIn(language)}>
      <QueryClientProvider client={client}>
        <OrderPaymentLink data={order} />
        <Toaster />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return client;
};

const orderLoadsAfterAbandon = () => {
  const paths = fetchMock.mock.calls.map(([path]) => path);
  return paths
    .slice(paths.findIndex((path) => path.endsWith('/abandon')) + 1)
    .filter((path) => path.startsWith('/admin/orders/'));
};

const openCollection: Collection = { status: 'not_paid', amount: 40, currency_code: 'eur' };

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  clipboard.denied = false;
  copied.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: (text: string) => {
        if (clipboard.denied) {
          return Promise.reject(new Error('denied'));
        }
        copied.push(text);
        return Promise.resolve();
      },
    },
    configurable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('OrderPaymentLink', () => {
  it('erscheint in der Seitenspalte der Bestellung', () => {
    expect(config).toMatchObject({ zone: 'order.details.side' });
  });

  it('zeigt nichts, wenn keine offene Zahlung existiert', async () => {
    stubBackend([{ ...openCollection, status: 'completed' }]);
    renderWidget();

    await vi.waitFor(() => expect(fetchMock.mock.calls).not.toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Offene Zahlung')).toBeNull();
  });

  it('zeigt den offenen Betrag und den Button', async () => {
    stubBackend([openCollection]);
    renderWidget();

    expect(await screen.findByText('40,00 €')).toBeTruthy();
    expect(screen.getByText('Offene Zahlung')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zahlungslink erstellen und kopieren' })).toBeTruthy();
  });

  it.each([
    ['en', '€40.00', 'Create and copy payment link'],
    ['enGB', '€40.00', 'Create and copy payment link'],
    ['fr', '40,00 €', 'Create and copy payment link'],
  ])('zeigt Betrag und Button in der Admin-Sprache %s, sonst englisch', async (language, amount, button) => {
    stubBackend([openCollection]);
    renderWidget(language);

    expect(await screen.findByText(amount)).toBeTruthy();
    expect(screen.getByRole('button', { name: button })).toBeTruthy();
  });

  it('weist darauf hin, dass der Link per E-Mail an die Bestelladresse geht', async () => {
    stubBackend([openCollection]);
    renderWidget();

    expect(await screen.findByText(/Der Link geht beim Erstellen per E-Mail an die Bestelladresse/)).toBeTruthy();
  });

  it('erstellt den Link für die Bestellung, kopiert die URL und zeigt sie an', async () => {
    stubBackend([openCollection], { body: { payment_link: { url: 'https://shop.test/pay/abc' } } });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Zahlungslink erstellen und kopieren' }));

    expect(await screen.findByText('https://shop.test/pay/abc')).toBeTruthy();
    expect(copied).toEqual(['https://shop.test/pay/abc']);
    const [, init] = fetchMock.mock.calls.find(([path]) => path === '/admin/payment-links') ?? [];
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ order_id: 'order_1' }));
    expect(await screen.findByText('Zahlungslink kopiert')).toBeTruthy();
  });

  it('sendet die Link-Erstellung als JSON mit dem Session-Cookie des Dashboards', async () => {
    stubBackend([openCollection], { body: { payment_link: { url: 'https://shop.test/pay/abc' } } });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Zahlungslink erstellen und kopieren' }));

    await screen.findByText('https://shop.test/pay/abc');
    const [, init] = fetchMock.mock.calls.find(([path]) => path === '/admin/payment-links') ?? [];
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  it('weist auf manuelles Kopieren hin, wenn die Zwischenablage fehlschlägt', async () => {
    clipboard.denied = true;
    stubBackend([openCollection], { body: { payment_link: { url: 'https://shop.test/pay/abc' } } });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Zahlungslink erstellen und kopieren' }));

    expect(await screen.findByText('Zahlungslink erstellt, bitte unten kopieren')).toBeTruthy();
    expect(screen.getByText('https://shop.test/pay/abc')).toBeTruthy();
  });

  it('meldet einen Fehler der Link-Erstellung, zum Beispiel fehlende STOREFRONT_URL', async () => {
    stubBackend([openCollection], { status: 400, body: { message: 'STOREFRONT_URL fehlt' } });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Zahlungslink erstellen und kopieren' }));

    expect(await screen.findByText('Zahlungslink konnte nicht erstellt werden')).toBeTruthy();
    expect(await screen.findByText('STOREFRONT_URL fehlt')).toBeTruthy();
    expect(copied).toEqual([]);
  });

  it('nennt den HTTP-Status, wenn die Fehlerantwort kein Objekt mit einer Meldung ist', async () => {
    stubBackend([openCollection], { status: 502, statusText: 'Bad Gateway', body: 'upstream down' });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Zahlungslink erstellen und kopieren' }));

    expect(await screen.findByText('Bad Gateway')).toBeTruthy();
  });

  it('zeigt einen Hinweis, wenn die Zahlungen nicht geladen werden können', async () => {
    fetchMock.mockImplementation(() => reply({ status: 500, body: {} }));
    renderWidget();

    expect((await screen.findByRole('alert')).textContent).toContain('Offene Zahlungen konnten nicht geladen werden');
  });
});

const abandonCalls = () => fetchMock.mock.calls.filter(([path]) => path === '/admin/payment-links/paycol_1/abandon');
const stuckReads = () => fetchMock.mock.calls.filter(([path]) => path.startsWith('/admin/payment-links?order_id='));
const collectionReads = () => fetchMock.mock.calls.filter(([path]) => path.startsWith('/admin/orders/order_1?'));

describe('OrderPaymentLink bei hängender Link-Zahlung', () => {
  const authorized: Collection = { status: 'authorized', amount: 100, currency_code: 'eur' };
  it('zeigt keinen Knopf, solange der Server keine hängende Zahlung meldet', async () => {
    stubBackend([authorized]);
    renderWidget();

    await vi.waitFor(() => expect(stuckReads()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('button', { name: 'Link-Zahlung aufgeben' })).toBeNull();
  });

  it('zeigt keinen Knopf, wenn die Abfrage scheitert', async () => {
    stubBackend([authorized], undefined, { status: 500, body: {} });
    renderWidget();

    await vi.waitFor(() => expect(stuckReads()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('button', { name: 'Link-Zahlung aufgeben' })).toBeNull();
  });

  it('erklärt, dass die Zahlung hängt und die Bestellung deshalb gesperrt ist', async () => {
    stubBackend([authorized], undefined, stuckPayment);
    renderWidget();

    expect(await screen.findByText('Zahlung per Link hängt')).toBeTruthy();
    expect(screen.getByText(/für Änderungen gesperrt/)).toBeTruthy();
  });

  it('fragt vor dem Aufgeben nach und nennt die Folgen', async () => {
    stubBackend([authorized], undefined, stuckPayment);
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Link-Zahlung aufgeben?')).toBeTruthy();
    expect(within(dialog).getByText(/100,00.€ wird storniert/)).toBeTruthy();
    expect(within(dialog).getByText(/Es wird kein Geld eingezogen oder erstattet/)).toBeTruthy();
    expect(within(dialog).getByText(/Der bisherige Link wird ungültig/)).toBeTruthy();
    expect(within(dialog).getByText(/falls noch ein Betrag offen ist/)).toBeTruthy();
    expect(abandonCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
  });

  it('ruft nichts auf, wenn die Rückfrage abgebrochen wird', async () => {
    stubBackend([authorized], undefined, stuckPayment);
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));

    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Abbrechen' }));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(abandonCalls()).toHaveLength(0);
  });

  it('lädt neu, wenn das Dashboard nach einer Erstattung oder einem Einzug alle Bestelldetails invalidiert', async () => {
    stubBackend([authorized], undefined, stuckPayment);
    const client = renderWidget();
    await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' });
    await vi.waitFor(() => expect(collectionReads()).toHaveLength(1));
    const collectionReadsBefore = collectionReads().length;

    await client.invalidateQueries({ queryKey: ['orders', 'detail'] });

    await vi.waitFor(() => expect(stuckReads()).toHaveLength(2));
    expect(collectionReads().length).toBeGreaterThan(collectionReadsBefore);
  });

  it('gibt die Zahlung nach der Bestätigung auf, meldet den Erfolg und lädt neu', async () => {
    stubBackend([authorized], undefined, stuckPayment);
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));
    const readsBefore = stuckReads().length;

    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Link-Zahlung aufgeben' }),
    );

    expect(
      await screen.findByText(
        'Link-Zahlung aufgegeben, ein neuer Zahlungslink ist möglich, falls noch ein Betrag offen ist',
      ),
    ).toBeTruthy();
    expect(abandonCalls()).toHaveLength(1);
    expect(abandonCalls()[0]?.[1]?.method).toBe('POST');
    await vi.waitFor(() => expect(stuckReads().length).toBeGreaterThan(readsBefore));
  });

  it('lädt nach dem Aufgeben auch dann neu, wenn die Antwort keinen Body hat', async () => {
    fetchMock.mockImplementation((path) => {
      if (path.endsWith('/abandon')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return reply(
        path.startsWith('/admin/payment-links?')
          ? stuckPayment
          : { body: { order: { payment_collections: [authorized] } } },
      );
    });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));
    await vi.waitFor(() => expect(stuckReads()).toHaveLength(1));

    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Link-Zahlung aufgeben' }),
    );

    await vi.waitFor(() => expect(stuckReads()).toHaveLength(2));
  });

  it('meldet die Ablehnung des Servers im Klartext', async () => {
    fetchMock.mockImplementation((path, init) => {
      if (init?.method === 'POST' && path.endsWith('/abandon')) {
        return reply({ status: 409, body: { message: 'PayPal hält die Autorisierung noch.' } });
      }
      return reply(
        path.startsWith('/admin/payment-links?')
          ? stuckPayment
          : { body: { order: { payment_collections: [authorized] } } },
      );
    });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));

    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Link-Zahlung aufgeben' }),
    );

    expect(await screen.findByText('PayPal hält die Autorisierung noch.')).toBeTruthy();
  });
  it("lädt nach dem Aufgeben alle Abfragen der Bestellseite neu, auch die mit Schlüsseln außerhalb von ['orders']", async () => {
    stubBackend([authorized], undefined, stuckPayment);
    const client = renderWidget();
    client.setQueryData(['order_preview', 'order_1'], {});
    client.setQueryData(['payment_collections', 'paycol_1'], {});
    const invalidated: string[] = [];
    client.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'invalidate') {
        invalidated.push(event.query.queryHash);
      }
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Link-Zahlung aufgeben' }));

    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Link-Zahlung aufgeben' }),
    );

    const everyQuery = () =>
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.queryHash)
        .toSorted();
    await vi.waitFor(() => expect(invalidated.toSorted()).toEqual(everyQuery()));
    expect(everyQuery()).toHaveLength(4);
    await vi.waitFor(() => expect(orderLoadsAfterAbandon()).toHaveLength(1));
  });
});
