// What a harness's accounts have used, as GET and POST /api/settings/accounts/{harness}/quota answer it. How an account is
// signed in says nothing about it (harness-account.ts): an API key can have a balance, a login a window.

/** A share of a time window. What the harness does not say is absent, never 0. */
export type QuotaWindow = { type: 'window'; id: string; label: string; usedPercent?: number; resetsAt?: string };
/** An amount left, in decimal strings; `unit` (a currency, a credit) when the harness names one. */
export type QuotaBalance = {
  type: 'balance'; label: string; total: string; unit?: string; parts?: { label: string; total: string }[];
};
export type QuotaMeter = QuotaWindow | QuotaBalance;

/**
 * An account's last query, at `checkedAt`. `unavailable`: the harness has no figures for this account. `failed`: `meters`
 * are still those of `dataAt`, none when there never were any.
 */
export type AccountQuota = { status: 'ok' | 'unavailable' | 'failed'; checkedAt: string; dataAt?: string; meters: QuotaMeter[] };

/** Minutes between the host's own queries; 0 is off. */
export const quotaIntervals = [0, 30, 60] as const;
export type QuotaInterval = (typeof quotaIntervals)[number];

export type HarnessQuota = {
  /** Whether the host can query this harness at all. */
  supported: boolean;
  interval: QuotaInterval;
  /** When the host queries next by itself. */
  nextAt?: string;
  /** What to know before turning the host's own queries on. */
  note?: string;
  /** By account id; an account never queried is absent. */
  accounts: Record<string, AccountQuota>;
};
export type QuotaAction = { action: 'refresh' } | { interval: QuotaInterval };
