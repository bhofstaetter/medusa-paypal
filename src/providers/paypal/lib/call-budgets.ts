// A cart completion holds its lock for 120 s, so one call must end well inside that (guard: medusa-internals.test.ts)
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
// A failed webhook is retried up to 3 times unless the shop sets webhook_retries; together no longer than one unbudgeted
// attempt (guard: medusa-internals.test.ts)
export const WEBHOOK_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 60_000 };
