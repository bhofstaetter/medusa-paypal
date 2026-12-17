// Medusas Abschluss-Sperre läuft nach 120 s ab; Budgets und Aufrufzahl unter ihr in docs/paypal-two-windows.md
export const CALL_LIMITS = { timeoutMs: 8000, retries: 2, budgetMs: 8000 };
export const MONEY_POST_LIMITS = { timeoutMs: 30_000, retries: 2, budgetMs: 36_000 };
