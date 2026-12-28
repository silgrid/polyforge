export type QuotaWindow = { type: 'limit'; id: string; label: string; usedPercent?: number; resetsAt?: string };
export type QuotaBalance = {
  type: 'balance'; label: string; total: string; unit?: string; parts?: { label: string; total: string }[];
};
export type QuotaMeter = QuotaWindow | QuotaBalance;

export type AccountQuota = { status: 'ok' | 'unavailable' | 'failed'; checkedAt: string; dataAt?: string; meters: QuotaMeter[] };

export const quotaIntervals = [0, 30, 60] as const;
export type QuotaInterval = (typeof quotaIntervals)[number];

export type HarnessQuota = {
  supported: boolean;
  interval: QuotaInterval;
  nextAt?: string;
  note?: string;
  accounts: Record<string, AccountQuota>;
};
export type QuotaAction = { action: 'refresh' } | { interval: QuotaInterval };
