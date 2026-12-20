// A cart completion holds its lock for 120 s, so one request must end well inside that (guard: medusa-internals.test.ts)
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
// budgetMs limits one PayPal request, a webhook run makes several (signature check, order read). With the Redis event
// bus a failing webhook runs up to 3 times in total (1 + 2 retries; the local bus does not retry) unless the shop sets
// webhook_retries; the runs add up (guard: medusa-internals.test.ts)
export const WEBHOOK_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 60_000 };
