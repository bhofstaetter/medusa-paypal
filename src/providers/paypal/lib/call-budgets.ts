// A cart completion holds its lock for 120 s, so one request must end well inside that (guard: medusa-internals.test.ts)
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
// Medusa deletes old sessions under a cart lock that expires after 10 s; deletePayment's order read, void and check of
// the void stay below it together, leaving 2.5 s for Medusa's own steps
// A check under a lock of the plugin (held payment, abandon): the token call and the call itself, no retry
export const CHECK_LIMITS = { timeoutMs: 5000, retries: 0, budgetMs: 10_000 };
export const DELETE_LIMITS = { timeoutMs: 2500, retries: 2, budgetMs: 2500 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
// budgetMs limits one PayPal request, a webhook run makes several (signature check, order read). With the Redis event
// bus a failing webhook runs up to 3 times in total (1 + 2 retries; the local bus does not retry) unless the shop sets
// webhook_retries; the runs add up (guard: medusa-internals.test.ts)
export const WEBHOOK_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 60_000 };
