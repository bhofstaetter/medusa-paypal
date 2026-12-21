// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adminI18nIn } from '../admin/__tests__/admin-i18n';
import OrderPaypalFees from '../admin/widgets/order-paypal-fees';
import { breakdownOf, recordedBody, recordedCapture, recordedRefund } from '../providers/paypal/_testing';

const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();

const reply = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

const stubPayments = (payments: unknown[]) =>
  fetchMock.mockImplementation(() => reply({ order: { payment_collections: [{ payments }] } }));

const renderWidget = (language = 'de') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The widget reads only the id of the order
  const order = { id: 'order_1' } as Parameters<typeof OrderPaypalFees>[0]['data'];
  render(
    <I18nextProvider i18n={adminI18nIn(language)}>
      <QueryClientProvider client={client}>
        <OrderPaypalFees data={order} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return client;
};

const money = (value: string, currency_code = 'EUR') => ({ currency_code, value });

// The fees PayPal sent for the recorded capture (10.50 EUR gross, 0.55 fee, 9.95 net) and its two refunds
const breakdown = breakdownOf(recordedCapture('COMPLETED'));
const REFUND1 = breakdownOf(recordedRefund());
const REFUND2 = breakdownOf(recordedBody('authorize-capture-refund', 'refund rest'));
// Deliberately partial: PayPal lists no fee yet
const grossOnly = { gross_amount: breakdown['gross_amount'] };

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('OrderPaypalFees', () => {
  it('zeigt Brutto, PayPal-Gebühr und Netto im deutschen Format', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: breakdown } }]);
    renderWidget();

    expect((await screen.findByText('Brutto')).parentElement?.textContent).toContain('10,50\u00a0€');
    expect(screen.getByText('PayPal-Gebühr').parentElement?.textContent).toContain('0,55\u00a0€');
    expect(screen.getByText('Netto').parentElement?.textContent).toContain('9,95\u00a0€');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/orders/order_1?fields=*payment_collections.payments');
  });

  it('zeigt die Gebühren auf Englisch, wenn der Admin englisch ist', async () => {
    stubPayments([
      {
        id: 'pay_1',
        data: {
          seller_receivable_breakdown: breakdown,
          seller_payable_breakdowns: { R1: REFUND2 },
        },
      },
    ]);
    renderWidget('en');

    expect([
      await screen.findByText('PayPal fees'),
      screen.getByText('Gross'),
      screen.getByText('PayPal fee'),
      screen.getByText('Net'),
      screen.getByText('Refunded fee (R1)'),
    ]).toHaveLength(5);
  });

  it.each([
    ['de', '59.90', 'EUR', '59,90 €'],
    ['en', '59.90', 'EUR', '€59.90'],
    ['de', '-1.49', 'EUR', '-1,49 €'],
    ['de', '100', 'JPY', '100 ¥'],
    ['en', '59.90', 'EURO', '59.90 EURO'],
  ])('zeigt in %s den PayPal-Wert %s %s als %s', async (language, value, currency, shown) => {
    const shownGross = { gross_amount: money(value, currency) };
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: shownGross } }]);
    renderWidget(language);

    expect(await screen.findByText(shown)).toBeTruthy();
  });

  it('zeigt die erstattete Gebühr je Erstattung', async () => {
    stubPayments([
      {
        id: 'pay_1',
        data: {
          seller_receivable_breakdown: breakdown,
          seller_payable_breakdowns: {
            REFUND1,
            REFUND2,
            // Deliberately partial: a refund without a fee
            REFUND3: { gross_amount: REFUND1['gross_amount'] },
          },
        },
      },
    ]);
    renderWidget();

    expect(await screen.findByText('0,06 €')).toBeTruthy();
    expect(screen.getByText('Erstattete Gebühr (REFUND1)')).toBeTruthy();
    expect(screen.getByText('0,14 €')).toBeTruthy();
    expect(screen.getByText('Erstattete Gebühr (REFUND2)')).toBeTruthy();
    expect(screen.queryByText('Erstattete Gebühr (REFUND3)')).toBeNull();
  });

  it('zeigt Brutto auch, wenn der Breakdown nur gross_amount enthält', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: grossOnly } }]);
    renderWidget();

    expect((await screen.findByText('Brutto')).parentElement?.textContent).toContain('10,50\u00a0€');
    expect(screen.queryByText('PayPal-Gebühr')).toBeNull();
    expect(screen.queryByText('Netto')).toBeNull();
  });

  it('zeigt die erstattete Gebühr auch ohne Breakdown der Zahlung', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_payable_breakdowns: { REFUND1 } } }]);
    renderWidget();

    expect((await screen.findByText('Erstattete Gebühr (REFUND1)')).parentElement?.textContent).toContain(
      '0,06\u00a0€',
    );
    expect(screen.queryByText('Brutto')).toBeNull();
  });

  it('lädt neu, wenn das Dashboard nach einer Erstattung alle Bestelldetails invalidiert', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: breakdown } }]);
    const client = renderWidget();
    await screen.findByText('Brutto');

    await client.invalidateQueries({ queryKey: ['orders', 'detail'] });

    await vi.waitFor(() => expect(fetchMock.mock.calls).toHaveLength(2));
  });

  it('zeigt die Zahlungsart, die der Käufer bei PayPal angeklickt hat', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: breakdown, funding_source: 'card' } }]);
    renderWidget();

    expect((await screen.findByText('Bezahlt mit')).parentElement?.textContent).toBe('Bezahlt mitcard');
  });

  it('zeigt die Zahlungsart auf Englisch und auch vor der Erfassung ohne Gebühren', async () => {
    stubPayments([{ id: 'pay_1', data: { funding_source: 'sepa' } }]);
    renderWidget('en');

    expect((await screen.findByText('Paid with')).parentElement?.textContent).toBe('Paid withsepa');
    expect(screen.getByText('PayPal fees')).toBeTruthy();
    expect(screen.queryByText('Gross')).toBeNull();
  });

  it('zeigt keine Zahlungsart, wenn sie unbekannt ist', async () => {
    stubPayments([{ id: 'pay_1', data: { seller_receivable_breakdown: breakdown, funding_source: 7 } }]);
    renderWidget();

    await screen.findByText('Brutto');
    expect(screen.queryByText('Bezahlt mit')).toBeNull();
  });

  it('zeigt nichts ohne Breakdown', async () => {
    stubPayments([
      { id: 'pay_1', data: { id: 'ORDER1' } },
      { id: 'pay_2', data: null },
    ]);
    renderWidget();

    await vi.waitFor(() => expect(fetchMock.mock.calls).not.toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('PayPal-Gebühren')).toBeNull();
  });

  it('zeigt einen Hinweis, wenn die Zahlungen nicht geladen werden können', async () => {
    fetchMock.mockImplementation(() => reply({}, 500));
    renderWidget();

    expect((await screen.findByRole('alert')).textContent).toContain('PayPal-Gebühren konnten nicht geladen werden');
  });
});
