// A cart completion holds its lock for 120 s, so one request must end well inside that (guard: medusa-internals.test.ts)
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
// A check under a lock of the plugin (held payment, abandon): the token call and the call itself, no retry
export const CHECK_LIMITS = { timeoutMs: 5000, retries: 0, budgetMs: 10_000 };
// Medusa deletes old sessions under a cart lock that expires 10 s after it was taken (create-payment-sessions, and the
// cart workflows whose payment refresh runs under the parent's lock). deletePayment asks PayPal only for a session that
// may hold money (mayHoldMoney); then its order read, void and check of the void take at most 3 x 2.5 s. The rest of
// the 10 s belongs to Medusa's own steps, which this plugin does not bound
export const DELETE_LIMITS = { timeoutMs: 2500, retries: 2, budgetMs: 2500 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
// budgetMs limits one PayPal request, a webhook run makes several (signature check, order read). With the Redis event
// bus a failing webhook runs up to 3 times in total (1 + 2 retries; the local bus does not retry) unless the shop sets
// webhook_retries; the runs add up (guard: medusa-internals.test.ts)
export const WEBHOOK_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 60_000 };
