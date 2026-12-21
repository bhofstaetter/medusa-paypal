type Reader = (value: unknown) => unknown;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function stringFieldsOf(value: unknown, fields: string[]): Record<string, string> | undefined {
  const source = recordOf(value);
  const entries = fields.flatMap((field): [string, string][] => {
    const entry = source?.[field];
    return typeof entry === 'string' ? [[field, entry]] : [];
  });
  return entries.length === fields.length ? Object.fromEntries(entries) : undefined;
}

const moneyOf: Reader = (value) => stringFieldsOf(value, ['currency_code', 'value']);
const exchangeRateOf: Reader = (value) => stringFieldsOf(value, ['source_currency', 'target_currency', 'value']);

const RECEIVABLE_FIELDS: Record<string, Reader> = {
  gross_amount: moneyOf,
  paypal_fee: moneyOf,
  net_amount: moneyOf,
  receivable_amount: moneyOf,
  exchange_rate: exchangeRateOf,
};

const PAYABLE_FIELDS: Record<string, Reader> = {
  gross_amount: moneyOf,
  paypal_fee: moneyOf,
  net_amount: moneyOf,
};

function breakdownOf(value: unknown, fields: Record<string, Reader>): Record<string, unknown> | undefined {
  const source = recordOf(value);
  const entries = Object.entries(fields).flatMap(([field, read]): [string, unknown][] => {
    const entry = read(source?.[field]);
    return entry === undefined ? [] : [[field, entry]];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function payableBreakdownsOf(data: Record<string, unknown> | undefined): Record<string, unknown> {
  const stored = recordOf(data?.['seller_payable_breakdowns']) ?? {};
  const entries = Object.entries(stored).flatMap(([refundId, breakdown]): [string, unknown][] => {
    const valid = breakdownOf(breakdown, PAYABLE_FIELDS);
    return valid ? [[refundId, valid]] : [];
  });
  return Object.fromEntries(entries);
}

export function receivableFeesOf(capture: { seller_receivable_breakdown?: unknown } | undefined) {
  const breakdown = breakdownOf(capture?.seller_receivable_breakdown, RECEIVABLE_FIELDS);
  return breakdown ? { seller_receivable_breakdown: breakdown } : {};
}

export function payableFeesOf(
  data: Record<string, unknown> | undefined,
  refund: { id?: string | undefined; seller_payable_breakdown?: unknown },
) {
  const breakdown = breakdownOf(refund.seller_payable_breakdown, PAYABLE_FIELDS);
  return breakdown
    ? { seller_payable_breakdowns: { ...payableBreakdownsOf(data), [String(refund.id)]: breakdown } }
    : {};
}

export function retainedFeesOf(data: Record<string, unknown> | undefined) {
  const receivable = receivableFeesOf({ seller_receivable_breakdown: data?.['seller_receivable_breakdown'] });
  const payable = payableBreakdownsOf(data);
  return { ...receivable, ...(Object.keys(payable).length > 0 && { seller_payable_breakdowns: payable }) };
}
