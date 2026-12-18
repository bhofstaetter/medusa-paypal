// Medusa's completion lock expires after 120 s
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
// Medusa's Redis event bus runs a failed webhook up to three times; together no longer than one unbudgeted attempt
export const WEBHOOK_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 60_000 };
